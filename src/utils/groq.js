const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export function isGroqConfigured() {
  return Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim());
}

export async function callGroqChat({
  messages,
  model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
  temperature = 0.2,
  jsonMode = false,
  maxTokens = 1600,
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

function clampScore(val, fallback = 0) {
  const num = Number(val);
  if (Number.isNaN(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export async function analyzeCandidateWithGroq({
  candidate,
  job,
  otherJobs = [],
  resumeText = '',
}) {
  const otherJobsSummary = otherJobs.slice(0, 8).map((j) => ({
    id: j.id,
    title: j.title,
    department: j.department,
    location: j.jobLocation || j.location,
    requiredSkills: j.requiredSkills || [],
    experienceRange: j.experienceRange || '',
  }));

  const systemPrompt = `You are a senior Technical & HR Talent Acquisition Specialist performing professional ATS resume screening (on par with Greenhouse, Lever, and Workday).

CRITICAL INSTRUCTIONS:
1. Read the FULL "extractedResumeText" carefully if provided — it is the candidate's actual uploaded resume. Do NOT rely only on empty/partial profile fields when resume text is present.
2. Perform SEMANTIC skill matching (recognize synonyms, abbreviations, and equivalent real-world experience — e.g., "espresso/coffee making" matches "Beverage Preparation", "POS/billing" matches "POS Operations", "team handling/shift lead" matches "Staff Supervision", "React.js" matches "React").
3. Score using this exact weighted rubric (each sub-score 0 to 100):
   - skillsScore (weight 40%): How well the candidate's skills & tools match the job's requiredSkills and implicit skills in the description.
   - roleAlignmentScore (weight 30%): How closely the candidate's actual past job titles, duties, and projects align with this role's title & responsibilities.
   - experienceScore (weight 20%): How well total years & seniority of experience fit the job's experienceRange (freshers applying to 0-2 yr roles should score 85-100 here).
   - domainFitScore (weight 10%): Industry/domain, education, certifications, and location fit.
   - matchScore = round(0.40 * skillsScore + 0.30 * roleAlignmentScore + 0.20 * experienceScore + 0.10 * domainFitScore).
4. Calibration:
   - A resume tailored specifically for the target job with matching skills, duties, and experience MUST score 82–97.
   - A partial/adjacent match should score 58–81.
   - Only mark isRoleMismatch = true when matchScore < 55 (genuinely unrelated background).
5. Also extract clean structured fields from the resume text into "parsedProfile" so the ATS can auto-populate the candidate profile.

Return ONLY valid JSON with this exact schema:
{
  "matchScore": number (0-100 integer),
  "scoreBreakdown": {
    "skillsScore": number (0-100),
    "roleAlignmentScore": number (0-100),
    "experienceScore": number (0-100),
    "domainFitScore": number (0-100)
  },
  "relevantSkills": string[] (skills from the job/domain clearly evidenced in the resume),
  "missingSkills": string[] (important required skills genuinely absent from the resume),
  "bonusSkills": string[] (valuable extra skills found in the resume),
  "experienceComparison": string (clear comparison of candidate's actual years vs job requirement),
  "isRoleMismatch": boolean,
  "mismatchReason": string (empty string if not a mismatch),
  "recommendationLabel": string ("Strong Match" | "Good Match" | "Moderate Match — HR Review" | "Role Mismatch — Consider Reassignment"),
  "aiSummary": string (concise 2-3 sentence evidence-based HR assessment citing concrete strengths/gaps from the resume),
  "suggestedInterviewQuestions": string[] (3 tailored interview questions grounded in this candidate's actual resume),
  "alternativeJobs": [
    { "jobId": string, "matchScore": number, "reason": string }
  ],
  "parsedProfile": {
    "currentTitle": string,
    "currentCompany": string,
    "totalExperienceYears": number,
    "education": string,
    "currentLocation": string,
    "skills": string[] (up to 12 concise skills extracted from the resume),
    "resumeSummary": string (2-sentence professional summary of the candidate)
  }
}`;

  const userPayload = {
    extractedResumeText: resumeText
      ? resumeText.slice(0, 12000)
      : '(No resume text extracted — evaluate from candidate profile fields below)',
    candidateProfile: {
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
      employmentType: job.employmentType,
      experienceRange: job.experienceRange,
      salaryRange: job.salaryRange,
      requiredSkills: job.requiredSkills || [],
      responsibilities: job.responsibilities || [],
      description: (job.description || '').slice(0, 2000),
    },
    otherOpenJobsInWorkspace: otherJobsSummary,
  };

  const content = await callGroqChat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    temperature: 0.15,
    jsonMode: true,
    maxTokens: 1600,
  });

  const parsed = JSON.parse(content);
  const breakdown = parsed.scoreBreakdown || {};
  const skillsScore = clampScore(breakdown.skillsScore, clampScore(parsed.matchScore, 0));
  const roleAlignmentScore = clampScore(breakdown.roleAlignmentScore, skillsScore);
  const experienceScore = clampScore(breakdown.experienceScore, skillsScore);
  const domainFitScore = clampScore(breakdown.domainFitScore, skillsScore);

  const weightedScore = Math.round(
    0.4 * skillsScore +
      0.3 * roleAlignmentScore +
      0.2 * experienceScore +
      0.1 * domainFitScore,
  );
  const matchScore = clampScore(
    parsed.matchScore !== undefined ? Math.round((Number(parsed.matchScore) + weightedScore) / 2) : weightedScore,
    weightedScore,
  );

  const isRoleMismatch = Boolean(parsed.isRoleMismatch ?? matchScore < 55);
  const recommendationLabel =
    String(parsed.recommendationLabel || '') ||
    (matchScore < 55
      ? 'Role Mismatch — Consider Reassignment'
      : matchScore < 72
        ? 'Moderate Match — HR Review'
        : matchScore < 85
          ? 'Good Match'
          : 'Strong Match');

  const rawProfile = parsed.parsedProfile || {};
  const parsedProfile = {
    currentTitle: String(rawProfile.currentTitle || '').trim(),
    currentCompany: String(rawProfile.currentCompany || '').trim(),
    totalExperienceYears: Number.isFinite(Number(rawProfile.totalExperienceYears))
      ? Number(rawProfile.totalExperienceYears)
      : null,
    education: String(rawProfile.education || '').trim(),
    currentLocation: String(rawProfile.currentLocation || '').trim(),
    skills: Array.isArray(rawProfile.skills)
      ? rawProfile.skills.map((s) => String(s).trim()).filter(Boolean).slice(0, 12)
      : [],
    resumeSummary: String(rawProfile.resumeSummary || '').trim(),
  };

  return {
    matchScore,
    scoreBreakdown: {
      skillsScore,
      roleAlignmentScore,
      experienceScore,
      domainFitScore,
    },
    relevantSkills: Array.isArray(parsed.relevantSkills) ? parsed.relevantSkills : [],
    missingSkills: Array.isArray(parsed.missingSkills) ? parsed.missingSkills : [],
    bonusSkills: Array.isArray(parsed.bonusSkills) ? parsed.bonusSkills : [],
    experienceComparison: String(parsed.experienceComparison || ''),
    isRoleMismatch,
    mismatchReason: isRoleMismatch ? String(parsed.mismatchReason || '') : '',
    recommendationLabel,
    aiSummary: String(parsed.aiSummary || ''),
    suggestedInterviewQuestions: Array.isArray(parsed.suggestedInterviewQuestions)
      ? parsed.suggestedInterviewQuestions.slice(0, 5)
      : [],
    alternativeJobs: Array.isArray(parsed.alternativeJobs) ? parsed.alternativeJobs : [],
    parsedProfile,
    resumeParsed: Boolean(resumeText && resumeText.length > 30),
    poweredBy: 'Ashoka AI',
    analyzedAt: new Date().toISOString(),
  };
}
