import { Router } from 'express';
import {
  isCloudinaryReady,
  uploadBufferToCloudinary,
  uploadMemory,
} from '../config/cloudinary.js';
import { prisma } from '../config/prisma.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { analyzeCandidateWithGroq, isGroqConfigured } from '../utils/groq.js';
import { sendApplicationReceivedEmail } from '../utils/mailer.js';
import { extractResumeTextFromBuffer } from '../utils/resumeParser.js';

export const publicRouter = Router();

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeEmploymentType(raw) {
  const val = String(raw || '').toLowerCase();
  if (val.includes('part')) return 'Part-time';
  if (val.includes('contract')) return 'Contract';
  if (val.includes('intern')) return 'Internship';
  return 'Full-time';
}

function mapScreeningQuestionType(raw) {
  const val = String(raw || '').toUpperCase();
  if (['SHORT_ANSWER', 'PARAGRAPH', 'MULTIPLE_CHOICE', 'CHECKBOX', 'DROPDOWN'].includes(val)) {
    return val;
  }
  if (val.includes('TEXTAREA') || val.includes('LONG')) return 'PARAGRAPH';
  if (val.includes('MULTI') || val.includes('RADIO')) return 'MULTIPLE_CHOICE';
  if (val.includes('CHECK')) return 'CHECKBOX';
  if (val.includes('SELECT') || val.includes('DROP')) return 'DROPDOWN';
  return 'SHORT_ANSWER';
}

function toPublicScreeningForm(assessment) {
  if (!assessment) return null;
  const rawQuestions = Array.isArray(assessment.questions) ? assessment.questions : [];
  return {
    id: assessment.id,
    name: assessment.title,
    description: assessment.description || '',
    questions: rawQuestions.map((q, idx) => ({
      id: q.id || `q-${idx + 1}`,
      type: mapScreeningQuestionType(q.type),
      label: q.label || q.question || q.prompt || `Question ${idx + 1}`,
      required: q.required !== false,
      placeholder: q.placeholder || '',
      options: Array.isArray(q.options) ? q.options.map(String) : undefined,
    })),
  };
}

function toPublicQuiz(assessment) {
  if (!assessment) return null;
  const rawQuestions = Array.isArray(assessment.questions) ? assessment.questions : [];
  return {
    id: assessment.id,
    name: assessment.title,
    description: assessment.description || '',
    timeLimitSeconds: (Number(assessment.timeLimitMinutes) || 10) * 60,
    negativeMarking: {
      enabled: Boolean(assessment.negativeMarkingEnabled),
      deductionPerWrong: Number(assessment.negativeMarksPerWrong) || 0,
    },
    questions: rawQuestions.map((q, idx) => ({
      id: q.id || `mq-${idx + 1}`,
      question: q.question || q.prompt || q.label || `Question ${idx + 1}`,
      options: Array.isArray(q.options) ? q.options.map(String) : [],
      marks: Number(q.marks) || 1,
      // Intentionally omit correctOptionIndex / correctAnswer
    })),
  };
}

function formatPublicJob(job, brandMap, assessmentMap) {
  const brand = brandMap.get(job.brandId);
  const locationText = job.jobLocation || job.location || 'India';
  const [cityPart, statePart] = locationText.split(',').map((s) => s.trim());

  const screeningAssessment = job.customFormId ? assessmentMap.get(job.customFormId) : null;
  const quizAssessment = job.customQuizId ? assessmentMap.get(job.customQuizId) : null;

  return {
    id: job.id,
    atsJobId: job.id,
    slug: `${slugify(job.title)}-${slugify(job.id)}`,
    brand: brand?.name || 'TeaMax Cafe',
    organization: 'Ashoka Group',
    title: job.title,
    department: job.department || 'Operations',
    location: locationText,
    city: cityPart || locationText,
    state: statePart || (job.isAllIndia ? 'Pan-India' : 'India'),
    workMode: locationText.toLowerCase().includes('remote')
      ? 'Remote'
      : locationText.toLowerCase().includes('hybrid')
        ? 'Hybrid'
        : 'On-site',
    employmentType: normalizeEmploymentType(job.employmentType),
    experience: job.experienceRange || '0–3 years',
    salary: job.salaryRange || undefined,
    postedAt: job.postedAt ? new Date(job.postedAt).toISOString().slice(0, 10) : '',
    status: String(job.status || '').toLowerCase() === 'published' ? 'open' : 'closed',
    summary: (job.description || '').slice(0, 220) || `Open role for ${job.title} at ${brand?.name || 'TeaMax Cafe'}.`,
    description: job.description || `Join ${brand?.name || 'TeaMax Cafe'} as a ${job.title}.`,
    responsibilities: Array.isArray(job.responsibilities) ? job.responsibilities : [],
    requiredSkills: Array.isArray(job.requiredSkills) ? job.requiredSkills : [],
    benefits: [
      'Structured training & growth with Ashoka Group',
      'Performance incentives and career progression',
    ],
    aiScreeningEnabled: true,
    customFormId: job.customFormId || null,
    customQuizId: job.customQuizId || null,
    screeningForm: toPublicScreeningForm(screeningAssessment),
    assessmentQuiz: toPublicQuiz(quizAssessment),
  };
}

// GET /api/public/careers/jobs?brand=teamax
publicRouter.get(
  '/jobs',
  asyncHandler(async (req, res) => {
    const brandQuery = String(req.query.brand || '').trim().toLowerCase();

    const [brands, jobs, assessments] = await Promise.all([
      prisma.brand.findMany(),
      prisma.job.findMany({
        where: { status: 'Published' },
        orderBy: { postedAt: 'desc' },
      }),
      prisma.assessment.findMany(),
    ]);

    const brandMap = new Map(brands.map((b) => [b.id, b]));
    const assessmentMap = new Map(assessments.map((a) => [a.id, a]));

    const filteredJobs = brandQuery
      ? jobs.filter((job) => {
          const brand = brandMap.get(job.brandId);
          const haystack = [
            brand?.name,
            brand?.code,
            brand?.websiteDomain,
            ...(Array.isArray(job.publishedWebsites) ? job.publishedWebsites : []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return haystack.includes(brandQuery);
        })
      : jobs;

    const publicJobs = filteredJobs.map((job) =>
      formatPublicJob(job, brandMap, assessmentMap),
    );

    res.json({ jobs: publicJobs, total: publicJobs.length });
  }),
);

// GET /api/public/careers/jobs/:slugOrId
publicRouter.get(
  '/jobs/:slugOrId',
  asyncHandler(async (req, res) => {
    const key = String(req.params.slugOrId || '').trim().toLowerCase();
    const [brands, jobs, assessments] = await Promise.all([
      prisma.brand.findMany(),
      prisma.job.findMany({ where: { status: 'Published' } }),
      prisma.assessment.findMany(),
    ]);

    const brandMap = new Map(brands.map((b) => [b.id, b]));
    const assessmentMap = new Map(assessments.map((a) => [a.id, a]));

    const match = jobs.find(
      (j) =>
        j.id.toLowerCase() === key ||
        `${slugify(j.title)}-${slugify(j.id)}` === key,
    );

    if (!match) {
      return res.status(404).json({ error: 'Published job not found.' });
    }

    res.json({ job: formatPublicJob(match, brandMap, assessmentMap) });
  }),
);

// POST /api/public/careers/applications
publicRouter.post(
  '/applications',
  uploadMemory.single('resume'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const atsJobId = String(body.atsJobId || '').trim();
    const fullName = String(body.fullName || '').trim();
    const mobileNumber = String(body.mobileNumber || '').trim();
    const rawEmail = String(body.email || '').trim().toLowerCase();
    const source = String(body.source || 'TeaMax Cafe Career Website').trim();

    if (!atsJobId || !fullName || !mobileNumber) {
      return res.status(400).json({
        message: 'Job ID, full name, and mobile number are required.',
      });
    }

    const job = await prisma.job.findUnique({ where: { id: atsJobId } });
    if (!job) {
      return res.status(404).json({
        message: 'This job posting is no longer available in Ashoka Group ATS.',
      });
    }

    const brand = await prisma.brand.findUnique({ where: { id: job.brandId } });

    // Upload resume to Cloudinary if configured, otherwise store file name
    let resumeFileName = req.file?.originalname || '';
    let resumeFileUrl = '';
    if (req.file && isCloudinaryReady()) {
      try {
        const uploaded = await uploadBufferToCloudinary(req.file.buffer, {
          folder: 'resumes',
          originalName: req.file.originalname,
          resourceType: 'auto',
        });
        resumeFileUrl = uploaded.url;
      } catch (err) {
        console.error('Public career resume Cloudinary upload failed:', err.message);
      }
    }

    // Extract actual resume text from uploaded PDF/DOCX buffer for AI parsing & screening
    const extractedResumeText = req.file?.buffer
      ? await extractResumeTextFromBuffer(req.file.buffer, req.file.originalname)
      : '';

    // Run Groq AI resume parsing & job match scoring automatically on apply
    let aiEvaluation = null;
    if (isGroqConfigured() && extractedResumeText) {
      try {
        const otherJobs = await prisma.job.findMany({
          where: {
            workspaceId: job.workspaceId,
            status: 'Published',
            id: { not: job.id },
          },
        });
        const rawEval = await analyzeCandidateWithGroq({
          candidate: {
            fullName,
            email: rawEmail,
            phone: mobileNumber,
            resumeFileName,
            skills: [],
          },
          job,
          otherJobs,
          resumeText: extractedResumeText,
        });
        const jobById = new Map(otherJobs.map((j) => [j.id, j]));
        aiEvaluation = {
          ...rawEval,
          alternativeJobs: (rawEval.alternativeJobs || [])
            .map((alt) => {
              const matchedJob = jobById.get(alt.jobId);
              if (!matchedJob) return null;
              return {
                job: matchedJob,
                matchScore: Math.max(0, Math.min(100, Math.round(Number(alt.matchScore) || 0))),
                reason: alt.reason || '',
              };
            })
            .filter(Boolean)
            .slice(0, 3),
        };
      } catch (err) {
        console.error('Auto Groq resume screening on apply failed:', err.message);
      }
    }

    const parsedProfile = aiEvaluation?.parsedProfile || {};
    const nameParts = fullName.split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] || fullName;
    const lastName = nameParts.slice(1).join(' ');
    const initials = nameParts
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() || '')
      .join('') || 'CN';

    const cleanPhoneDigits = mobileNumber.replace(/\D/g, '');
    const email = rawEmail || `candidate.${cleanPhoneDigits || Date.now()}@career-portal.local`;

    // Find existing candidate by phone or email in this workspace, or create new
    let candidate = await prisma.candidate.findFirst({
      where: {
        workspaceId: job.workspaceId,
        OR: [{ phone: mobileNumber }, { email }],
      },
    });

    if (candidate) {
      candidate = await prisma.candidate.update({
        where: { id: candidate.id },
        data: {
          fullName,
          firstName,
          lastName,
          initials,
          email: rawEmail || candidate.email,
          phone: mobileNumber,
          currentLocation: parsedProfile.currentLocation || candidate.currentLocation,
          totalExperienceYears:
            parsedProfile.totalExperienceYears !== null &&
            parsedProfile.totalExperienceYears !== undefined
              ? parsedProfile.totalExperienceYears
              : candidate.totalExperienceYears,
          currentTitle: parsedProfile.currentTitle || candidate.currentTitle,
          currentCompany: parsedProfile.currentCompany || candidate.currentCompany,
          education: parsedProfile.education || candidate.education,
          skills:
            parsedProfile.skills && parsedProfile.skills.length > 0
              ? parsedProfile.skills
              : candidate.skills,
          resumeSummary: parsedProfile.resumeSummary || candidate.resumeSummary,
          resumeFileName: resumeFileName || candidate.resumeFileName,
          resumeFileUrl: resumeFileUrl || candidate.resumeFileUrl,
          resumeUpdatedAt: new Date(),
        },
      });
    } else {
      candidate = await prisma.candidate.create({
        data: {
          id: `cand-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          workspaceId: job.workspaceId,
          firstName,
          lastName,
          fullName,
          initials,
          email,
          phone: mobileNumber,
          currentLocation: parsedProfile.currentLocation || job.jobLocation || job.location || '',
          totalExperienceYears: parsedProfile.totalExperienceYears || 0,
          currentTitle: parsedProfile.currentTitle || '',
          currentCompany: parsedProfile.currentCompany || '',
          education: parsedProfile.education || '',
          skills: parsedProfile.skills || [],
          source,
          resumeFileName,
          resumeFileUrl,
          resumeSummary: parsedProfile.resumeSummary || '',
          resumeUpdatedAt: new Date(),
          tags: ['Career Website', brand?.name || 'TeaMax Cafe'].filter(Boolean),
        },
      });
    }

    const nowIso = new Date().toISOString();
    const appCode = `APP-${Date.now().toString().slice(-6)}`;
    const assignedAssessmentIds = [job.customFormId, job.customQuizId].filter(Boolean);

    const application = await prisma.application.create({
      data: {
        id: `app-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        applicationCode: appCode,
        workspaceId: job.workspaceId,
        candidateId: candidate.id,
        jobId: job.id,
        brandId: job.brandId,
        sourceWebsiteBrandId: job.brandId,
        sourceWebsiteName: brand?.name || body.brand || 'TeaMax Cafe',
        stage: 'Applied',
        status: 'Applied',
        screeningScore: aiEvaluation ? aiEvaluation.matchScore : null,
        screeningAnalysis: aiEvaluation || undefined,
        assignedAssessmentIds,
        notes: `Applied online via ${source}.`,
        timeline: [
          {
            label: 'Applied',
            status: 'Current',
            date: nowIso,
            note: `Application submitted via ${source}.`,
          },
        ],
      },
    });

    // Save Screening Form submission if present
    let linkedFormId = null;
    if (body.screeningSubmission) {
      try {
        const parsed = JSON.parse(body.screeningSubmission);
        linkedFormId = parsed.customFormId || job.customFormId || null;
        if (linkedFormId) {
          await prisma.assessmentSubmission.create({
            data: {
              id: `sub-form-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
              applicationId: application.id,
              candidateId: candidate.id,
              jobId: job.id,
              workspaceId: job.workspaceId,
              assessmentId: linkedFormId,
              assessmentTitle: parsed.formName || 'Screening Form',
              kind: 'FORM',
              answers: parsed.answers || [],
              manualEvaluationStatus: 'Pending Review',
            },
          });
        }
      } catch (err) {
        console.error('Failed to parse screeningSubmission:', err.message);
      }
    }

    // Save MCQ Quiz submission if present (and auto-score against DB assessment)
    let linkedQuizId = null;
    if (body.quizSubmission) {
      try {
        const parsed = JSON.parse(body.quizSubmission);
        linkedQuizId = parsed.customQuizId || job.customQuizId || null;
        if (linkedQuizId) {
          const quizAssessment = await prisma.assessment.findUnique({
            where: { id: linkedQuizId },
          });
          let autoScore = null;
          let maxScore = null;
          let scoreDisplay = 'Submitted';

          if (quizAssessment && Array.isArray(quizAssessment.questions)) {
            let earned = 0;
            let total = 0;
            const responses = Array.isArray(parsed.responses) ? parsed.responses : [];
            const responseMap = new Map(responses.map((r) => [r.questionId, r]));

            for (const q of quizAssessment.questions) {
              const marks = Number(q.marks) || 1;
              total += marks;
              const resp = responseMap.get(q.id);
              if (resp !== undefined && q.correctOptionIndex !== undefined) {
                if (Number(resp.selectedOptionIndex) === Number(q.correctOptionIndex)) {
                  earned += marks;
                } else if (quizAssessment.negativeMarkingEnabled) {
                  earned -= Number(quizAssessment.negativeMarksPerWrong) || 0;
                }
              }
            }
            autoScore = Math.max(0, earned);
            maxScore = total;
            scoreDisplay = `${autoScore} / ${maxScore}`;
          }

          await prisma.assessmentSubmission.create({
            data: {
              id: `sub-quiz-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
              applicationId: application.id,
              candidateId: candidate.id,
              jobId: job.id,
              workspaceId: job.workspaceId,
              assessmentId: linkedQuizId,
              assessmentTitle: parsed.quizName || quizAssessment?.title || 'MCQ Quiz',
              kind: 'QUIZ',
              answers: parsed.responses || [],
              autoScore,
              maxScore,
              scoreDisplay,
              manualEvaluationStatus: 'Evaluated',
            },
          });
        }
      } catch (err) {
        console.error('Failed to parse quizSubmission:', err.message);
      }
    }

    const mailResult = await sendApplicationReceivedEmail({
      candidateName: fullName,
      candidateEmail: email,
      jobTitle: job.title,
      brandName: brand?.name || body.brand || 'TeaMax Cafe',
      applicationCode: appCode,
    });

    await Promise.all([
      prisma.atsActivity.create({
        data: {
          id: `ats-act-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          workspaceId: job.workspaceId,
          title: 'New career website application',
          meta: `${fullName} applied for ${job.title} via ${source}`,
          createdAt: new Date(),
        },
      }),
      prisma.notificationLog.create({
        data: {
          id: `nlog-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          workspaceId: job.workspaceId,
          applicationId: application.id,
          candidateId: candidate.id,
          jobId: job.id,
          eventType: 'Application Received',
          channel: 'Email',
          deliveryStatus: mailResult.sent || mailResult.skipped ? 'Sent' : 'Failed',
          messagePreview: `New application ${appCode} from ${fullName} (${email} / ${mobileNumber}) for ${job.title} via ${source}.`,
          unread: true,
          sentAt: new Date(),
        },
      }),
    ]);

    res.status(201).json({
      success: true,
      isMockSubmission: false,
      applicationId: appCode,
      atsJobId: job.id,
      linkedFormId,
      linkedQuizId,
      message: `Application ${appCode} submitted successfully to Ashoka Group ATS! Our hiring team will review your profile shortly.`,
    });
  }),
);
