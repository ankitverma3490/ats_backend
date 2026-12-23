const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export function isGroqConfigured() {
  return Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim());
}

export async function callGroqChat({
  messages,
  model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  temperature = 0.2,
  jsonMode = false,
  maxTokens = 1024,
}) {
  const apiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured in backend .env');
  }

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const res = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Groq API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  return data?.choices?.[0]?.message?.content || '';
}

export async function analyzeCandidateWithGroq({ candidate, job, otherJobs = [] }) {
  const otherJobsSummary = otherJobs.slice(0, 8).map((j) => ({
    id: j.id,
    title: j.title,
    department: j.department,
    location: j.jobLocation || j.location,
    requiredSkills: j.requiredSkills || [],
    experienceRange: j.experienceRange || '',
  }));

  const systemPrompt = `You are an expert HR talent acquisition analyst for Ashoka Group ATS.
Evaluate how well a candidate matches a target job and return ONLY valid JSON with this exact schema:
{
  "matchScore": number (0 to 100 integer),
  "relevantSkills": string[],
  "missingSkills": string[],
  "experienceComparison": string,
  "isRoleMismatch": boolean (true if matchScore < 55),
  "mismatchReason": string (empty string if not a mismatch),
  "recommendationLabel": string (one of "Strong Match", "Moderate Match — HR Review", "Role Mismatch — Consider Reassignment"),
  "aiSummary": string (concise 2-sentence HR assessment),
  "suggestedInterviewQuestions": string[] (3 role-specific interview questions),
  "alternativeJobs": [
    { "jobId": string, "matchScore": number, "reason": string }
  ]
}`;

  const userPayload = {
    candidate: {
      fullName: candidate.fullName,
      currentTitle: candidate.currentTitle,
      currentCompany: candidate.currentCompany,
      totalExperienceYears: candidate.totalExperienceYears,
      education: candidate.education,
      currentLocation: candidate.currentLocation,
      skills: candidate.skills || [],
      resumeSummary: candidate.resumeSummary || '',
      resumeFileName: candidate.resumeFileName || '',
    },
    targetJob: {
      id: job.id,
      title: job.title,
      department: job.department,
      location: job.jobLocation || job.location,
      experienceRange: job.experienceRange,
      requiredSkills: job.requiredSkills || [],
      description: (job.description || '').slice(0, 1200),
    },
    otherOpenJobsInWorkspace: otherJobsSummary,
  };

  const content = await callGroqChat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    temperature: 0.2,
    jsonMode: true,
    maxTokens: 1024,
  });

  const parsed = JSON.parse(content);
  const matchScore = Math.max(0, Math.min(100, Math.round(Number(parsed.matchScore) || 0)));

  return {
    matchScore,
    relevantSkills: Array.isArray(parsed.relevantSkills) ? parsed.relevantSkills : [],
    missingSkills: Array.isArray(parsed.missingSkills) ? parsed.missingSkills : [],
    experienceComparison: String(parsed.experienceComparison || ''),
    isRoleMismatch: Boolean(parsed.isRoleMismatch ?? matchScore < 55),
    mismatchReason: String(parsed.mismatchReason || ''),
    recommendationLabel:
      String(parsed.recommendationLabel || '') ||
      (matchScore < 55
        ? 'Role Mismatch — Consider Reassignment'
        : matchScore < 75
          ? 'Moderate Match — HR Review'
          : 'Strong Match'),
    aiSummary: String(parsed.aiSummary || ''),
    suggestedInterviewQuestions: Array.isArray(parsed.suggestedInterviewQuestions)
      ? parsed.suggestedInterviewQuestions.slice(0, 5)
      : [],
    alternativeJobs: Array.isArray(parsed.alternativeJobs) ? parsed.alternativeJobs : [],
    poweredBy: 'Groq AI',
  };
}
