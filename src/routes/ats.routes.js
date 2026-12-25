import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import {
  analyzeCandidateWithGroq,
  callGroqChat,
  isGroqConfigured,
} from '../utils/groq.js';
import {
  sendEmail,
  sendInterviewInviteToCandidate,
  sendInterviewInviteToInterviewer,
} from '../utils/mailer.js';
import { extractResumeTextFromUrl } from '../utils/resumeParser.js';
import {
  DEFAULT_ONBOARDING_ITEMS,
  mapStageToDashboardStatus,
  mapStageToNotificationEvent,
} from '../utils/helpers.js';

export const atsRouter = Router();

atsRouter.use(requireAuth);

async function appendAtsActivity(workspaceId, title, meta) {
  return prisma.atsActivity.create({
    data: {
      id: `ats-act-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      workspaceId,
      title,
      meta,
      createdAt: new Date(),
    },
  });
}

async function createNotificationLog({
  workspaceId,
  applicationId = '',
  candidateId = '',
  jobId = '',
  eventType,
  channel = 'Email',
  deliveryStatus = 'Sent',
  messagePreview = '',
}) {
  return prisma.notificationLog.create({
    data: {
      id: `nlog-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      workspaceId,
      applicationId,
      candidateId,
      jobId,
      eventType,
      channel,
      deliveryStatus,
      messagePreview: messagePreview || `${channel} notification for ${eventType}.`,
      unread: true,
      sentAt: new Date(),
    },
  });
}

async function applyStageChange({ applicationId, newStage, noteText = '', actorName = 'HR' }) {
  const app = await prisma.application.findUnique({ where: { id: applicationId } });
  if (!app) return null;

  const nowIso = new Date().toISOString();
  const prevTimeline = Array.isArray(app.timeline)
    ? app.timeline.map((step) => ({ ...step, status: 'Completed' }))
    : [];
  const stepNote = String(noteText || '').trim() || `Stage updated to ${newStage} by ${actorName}`;

  const updatedApp = await prisma.application.update({
    where: { id: app.id },
    data: {
      stage: newStage,
      status: mapStageToDashboardStatus(newStage),
      timeline: [
        ...prevTimeline,
        {
          label: newStage,
          status: 'Current',
          date: nowIso,
          note: stepNote,
        },
      ],
    },
  });

  const [cand, job] = await Promise.all([
    prisma.candidate.findUnique({ where: { id: app.candidateId } }),
    prisma.job.findUnique({ where: { id: app.jobId } }),
  ]);

  const activity = await appendAtsActivity(
    updatedApp.workspaceId,
    `Pipeline stage updated to ${newStage}`,
    `${cand?.fullName || 'Candidate'} • ${job?.title || 'Job'}`,
  );

  let notification = null;
  const mappedEvent = mapStageToNotificationEvent(newStage);
  if (mappedEvent) {
    const channel =
      mappedEvent === 'Candidate Shortlisted' || mappedEvent === 'Onboarding Started'
        ? 'WhatsApp'
        : 'Email';
    const preview = `${mappedEvent} update sent to ${cand?.fullName || 'Candidate'} for ${job?.title || 'Role'}.`;
    let deliveryStatus = 'Sent';

    // Dispatch actual email for non-interview email stage updates (interview invites are sent by POST /interviews)
    if (
      channel === 'Email' &&
      mappedEvent !== 'Interview Scheduled' &&
      cand?.email
    ) {
      const mailRes = await sendEmail({
        to: cand.email,
        subject: `${mappedEvent} — ${job?.title || 'Ashoka Group'}`,
        text: `Hi ${cand.fullName || 'Candidate'},\n\n${stepNote || preview}\n\nRegards,\nAshoka Group HR Team`,
        html: `<p>Hi <strong>${cand.fullName || 'Candidate'}</strong>,</p><p>${stepNote || preview}</p><p>Regards,<br/><strong>Ashoka Group HR Team</strong></p>`,
      });
      deliveryStatus = mailRes.sent ? 'Sent' : mailRes.skipped ? 'Pending' : 'Failed';
    }

    notification = await createNotificationLog({
      workspaceId: updatedApp.workspaceId,
      applicationId: updatedApp.id,
      candidateId: updatedApp.candidateId,
      jobId: updatedApp.jobId,
      eventType: mappedEvent,
      channel,
      deliveryStatus,
      messagePreview: preview,
    });
  }

  return { application: updatedApp, activity, notification };
}

async function ensureOnboardingRecord(applicationId, { offerId = '', joiningDate = '' } = {}) {
  const existing = await prisma.onboarding.findUnique({ where: { applicationId } });
  if (existing) return { onboarding: existing, created: false };

  const app = await prisma.application.findUnique({ where: { id: applicationId } });
  if (!app) return { onboarding: null, created: false };

  const nowIso = new Date().toISOString();
  const checklist = DEFAULT_ONBOARDING_ITEMS.map((label, idx) => ({
    id: `chk-${Date.now()}-${idx}`,
    label,
    status: 'Pending',
    fileName: '',
    fileUrl: '',
    remarks: '',
    updatedAt: nowIso,
  }));

  const onboarding = await prisma.onboarding.create({
    data: {
      id: `onb-${Date.now()}`,
      applicationId: app.id,
      candidateId: app.candidateId,
      jobId: app.jobId,
      offerId,
      workspaceId: app.workspaceId,
      joiningDate: joiningDate || '2026-01-15',
      checklist,
    },
  });

  const [cand, job] = await Promise.all([
    prisma.candidate.findUnique({ where: { id: app.candidateId } }),
    prisma.job.findUnique({ where: { id: app.jobId } }),
  ]);

  const notification = await createNotificationLog({
    workspaceId: app.workspaceId,
    applicationId: app.id,
    candidateId: app.candidateId,
    jobId: app.jobId,
    eventType: 'Onboarding Started',
    channel: 'WhatsApp',
    deliveryStatus: 'Sent',
    messagePreview: `Onboarding checklist activated for ${cand?.fullName || 'Candidate'} (${job?.title || 'Role'}).`,
  });

  const activity = await appendAtsActivity(
    app.workspaceId,
    'Onboarding checklist started',
    `Initialized ${DEFAULT_ONBOARDING_ITEMS.length} onboarding documents for ${app.applicationCode}`,
  );

  return { onboarding, created: true, notification, activity };
}

// Bootstrap all ATS data in one request
atsRouter.get(
  '/bootstrap',
  asyncHandler(async (_req, res) => {
    const [
      brands,
      requisitions,
      jobs,
      candidates,
      applications,
      atsActivities,
      assessments,
      assessmentSubmissions,
      interviews,
      selections,
      offers,
      onboardings,
      notificationLogs,
      notificationTemplates,
      settingsRow,
      interviewers,
    ] = await Promise.all([
      prisma.brand.findMany({ orderBy: { id: 'asc' } }),
      prisma.requisition.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.job.findMany({ orderBy: { postedAt: 'desc' } }),
      prisma.candidate.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.application.findMany({ orderBy: { appliedAt: 'desc' } }),
      prisma.atsActivity.findMany({ orderBy: { createdAt: 'desc' }, take: 150 }),
      prisma.assessment.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.assessmentSubmission.findMany({ orderBy: { submittedAt: 'desc' } }),
      prisma.interview.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.selection.findMany({ orderBy: { decidedAt: 'desc' } }),
      prisma.offer.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.onboarding.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.notificationLog.findMany({ orderBy: { sentAt: 'desc' }, take: 200 }),
      prisma.notificationTemplate.findMany({ orderBy: { id: 'asc' } }),
      prisma.atsSettings.findUnique({ where: { id: 'default' } }),
      prisma.interviewer.findMany({ orderBy: { name: 'asc' } }),
    ]);

    res.json({
      brands,
      requisitions,
      jobs,
      candidates,
      applications,
      atsActivities,
      assessments,
      assessmentSubmissions,
      interviews,
      selections,
      offers,
      onboardings,
      notificationLogs,
      notificationTemplates,
      atsSettings: settingsRow || null,
      interviewers,
    });
  }),
);

// Requisitions
atsRouter.post(
  '/requisitions',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const prefix = payload.workspaceId === 'external-franchise' ? 'FRN' : 'INT';
    const count = await prisma.requisition.count();
    const brand = payload.brandId
      ? await prisma.brand.findUnique({ where: { id: payload.brandId } })
      : null;

    const requisition = await prisma.requisition.create({
      data: {
        id: `req-${Date.now()}`,
        requisitionCode: `MPR-${prefix}-${100 + count + 1}`,
        workspaceId: payload.workspaceId,
        jobTitle: String(payload.jobTitle || '').trim(),
        brandId: payload.brandId,
        clientName: String(payload.clientName || '').trim() || brand?.name || '',
        department: String(payload.department || '').trim(),
        vacancies: Number(payload.vacancies) || 1,
        jobLocation: String(payload.jobLocation || '').trim(),
        reportingLocation: String(payload.reportingLocation || '').trim(),
        employmentType: payload.employmentType || 'Full-Time',
        salaryRange: String(payload.salaryRange || '').trim(),
        experience: String(payload.experience || '').trim(),
        jobDescription: String(payload.jobDescription || '').trim(),
        hiringReason: String(payload.hiringReason || '').trim(),
        priority: payload.priority || 'Medium',
        status: payload.status || 'Draft',
        requestedBy: req.user.fullName,
      },
    });

    const activity = await appendAtsActivity(
      requisition.workspaceId,
      'Manpower requisition created',
      `${requisition.jobTitle} (${requisition.requisitionCode}) • ${requisition.status}`,
    );

    res.status(201).json({ requisition, activity });
  }),
);

atsRouter.patch(
  '/requisitions/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.requisition.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Requisition not found.' });

    const payload = req.body || {};
    const requisition = await prisma.requisition.update({
      where: { id: existing.id },
      data: {
        jobTitle:
          payload.jobTitle !== undefined ? String(payload.jobTitle).trim() : existing.jobTitle,
        brandId: payload.brandId ?? existing.brandId,
        clientName:
          payload.clientName !== undefined
            ? String(payload.clientName).trim()
            : existing.clientName,
        department:
          payload.department !== undefined
            ? String(payload.department).trim()
            : existing.department,
        vacancies:
          payload.vacancies !== undefined ? Number(payload.vacancies) || 1 : existing.vacancies,
        jobLocation:
          payload.jobLocation !== undefined
            ? String(payload.jobLocation).trim()
            : existing.jobLocation,
        reportingLocation:
          payload.reportingLocation !== undefined
            ? String(payload.reportingLocation).trim()
            : existing.reportingLocation,
        employmentType: payload.employmentType ?? existing.employmentType,
        salaryRange:
          payload.salaryRange !== undefined
            ? String(payload.salaryRange).trim()
            : existing.salaryRange,
        experience:
          payload.experience !== undefined
            ? String(payload.experience).trim()
            : existing.experience,
        jobDescription:
          payload.jobDescription !== undefined
            ? String(payload.jobDescription).trim()
            : existing.jobDescription,
        hiringReason:
          payload.hiringReason !== undefined
            ? String(payload.hiringReason).trim()
            : existing.hiringReason,
        priority: payload.priority ?? existing.priority,
        status: payload.status ?? existing.status,
      },
    });

    const activity = await appendAtsActivity(
      requisition.workspaceId,
      'Manpower requisition updated',
      `${requisition.jobTitle} (${requisition.requisitionCode}) • ${requisition.status}`,
    );

    res.json({ requisition, activity });
  }),
);

// Jobs
atsRouter.post(
  '/jobs',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const prefix = payload.workspaceId === 'external-franchise' ? 'FRN' : 'INT';
    const count = await prisma.job.count();
    const brand = payload.brandId
      ? await prisma.brand.findUnique({ where: { id: payload.brandId } })
      : null;

    const publishedWebsites = Array.isArray(payload.publishedWebsites)
      ? payload.publishedWebsites
      : [payload.brandId];
    const vacancies = Number(payload.vacancies) || 1;
    const jobLocation = payload.isAllIndia ? 'All India' : String(payload.jobLocation || '').trim();

    const job = await prisma.job.create({
      data: {
        id: `job-${Date.now()}`,
        requisitionCode: `JOB-${prefix}-${100 + count + 1}`,
        workspaceId: payload.workspaceId,
        brandId: payload.brandId,
        clientName: String(payload.clientName || '').trim() || brand?.name || '',
        title: String(payload.title || '').trim(),
        department: String(payload.department || '').trim(),
        location: jobLocation,
        jobLocation,
        reportingLocation: String(payload.reportingLocation || '').trim(),
        employmentType: payload.employmentType || 'Full-Time',
        openings: vacancies,
        vacancies,
        filledCount: 0,
        experienceRange: String(payload.experienceRange || '').trim(),
        salaryRange: String(payload.salaryRange || '').trim(),
        description: String(payload.description || '').trim(),
        responsibilities: Array.isArray(payload.responsibilities) ? payload.responsibilities : [],
        requiredSkills: Array.isArray(payload.requiredSkills) ? payload.requiredSkills : [],
        status: payload.status || 'Draft',
        publishedWebsites,
        isAllIndia: Boolean(payload.isAllIndia),
        relocationAvailable: Boolean(payload.relocationAvailable),
        customFormId: payload.customFormId || null,
        customQuizId: payload.customQuizId || null,
        hiringManagerId: req.user.id,
        recruiterId: req.user.id,
        postedAt: new Date(),
        closingDate: payload.applicationDeadline
          ? new Date(`${payload.applicationDeadline}T18:00:00Z`)
          : new Date(),
        applicationDeadline: payload.applicationDeadline || '',
      },
    });

    let updatedRequisition = null;
    if (payload.sourceRequisitionId && job.status === 'Published') {
      updatedRequisition = await prisma.requisition
        .update({
          where: { id: payload.sourceRequisitionId },
          data: { status: 'Published' },
        })
        .catch(() => null);
    }

    const activity = await appendAtsActivity(
      job.workspaceId,
      job.status === 'Published'
        ? `Job published to ${job.publishedWebsites.length} brand portal(s)`
        : 'New job draft created',
      `${job.title} (${job.jobLocation})`,
    );

    res.status(201).json({ job, updatedRequisition, activity });
  }),
);

atsRouter.patch(
  '/jobs/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.job.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Job not found.' });

    const payload = req.body || {};
    const vacancies =
      payload.vacancies !== undefined ? Number(payload.vacancies) || 1 : existing.vacancies;
    const isAllIndia =
      payload.isAllIndia !== undefined ? Boolean(payload.isAllIndia) : existing.isAllIndia;
    const jobLocation = isAllIndia
      ? 'All India'
      : payload.jobLocation !== undefined
        ? String(payload.jobLocation).trim()
        : existing.jobLocation;

    const job = await prisma.job.update({
      where: { id: existing.id },
      data: {
        title: payload.title !== undefined ? String(payload.title).trim() : existing.title,
        brandId: payload.brandId ?? existing.brandId,
        clientName:
          payload.clientName !== undefined
            ? String(payload.clientName).trim()
            : existing.clientName,
        department:
          payload.department !== undefined
            ? String(payload.department).trim()
            : existing.department,
        location: jobLocation,
        jobLocation,
        reportingLocation:
          payload.reportingLocation !== undefined
            ? String(payload.reportingLocation).trim()
            : existing.reportingLocation,
        employmentType: payload.employmentType ?? existing.employmentType,
        openings: vacancies,
        vacancies,
        experienceRange:
          payload.experienceRange !== undefined
            ? String(payload.experienceRange).trim()
            : existing.experienceRange,
        salaryRange:
          payload.salaryRange !== undefined
            ? String(payload.salaryRange).trim()
            : existing.salaryRange,
        description:
          payload.description !== undefined
            ? String(payload.description).trim()
            : existing.description,
        responsibilities: Array.isArray(payload.responsibilities)
          ? payload.responsibilities
          : existing.responsibilities,
        requiredSkills: Array.isArray(payload.requiredSkills)
          ? payload.requiredSkills
          : existing.requiredSkills,
        status: payload.status ?? existing.status,
        publishedWebsites: Array.isArray(payload.publishedWebsites)
          ? payload.publishedWebsites
          : existing.publishedWebsites,
        isAllIndia,
        relocationAvailable:
          payload.relocationAvailable !== undefined
            ? Boolean(payload.relocationAvailable)
            : existing.relocationAvailable,
        customFormId:
          payload.customFormId !== undefined ? payload.customFormId : existing.customFormId,
        customQuizId:
          payload.customQuizId !== undefined ? payload.customQuizId : existing.customQuizId,
        applicationDeadline:
          payload.applicationDeadline !== undefined
            ? payload.applicationDeadline
            : existing.applicationDeadline,
        closingDate: payload.applicationDeadline
          ? new Date(`${payload.applicationDeadline}T18:00:00Z`)
          : existing.closingDate,
      },
    });

    const activity = await appendAtsActivity(
      job.workspaceId,
      'Job posting updated',
      `${job.title} • ${job.status}`,
    );

    res.json({ job, activity });
  }),
);

atsRouter.post(
  '/jobs/:id/publish',
  asyncHandler(async (req, res) => {
    const existing = await prisma.job.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Job not found.' });

    const selectedWebsites = req.body?.selectedWebsites;
    const websites =
      Array.isArray(selectedWebsites) && selectedWebsites.length > 0
        ? selectedWebsites
        : existing.publishedWebsites?.length
          ? existing.publishedWebsites
          : [existing.brandId || 'brd-ashoka-group'];

    const job = await prisma.job.update({
      where: { id: existing.id },
      data: {
        status: 'Published',
        publishedWebsites: websites,
      },
    });

    const brands = await prisma.brand.findMany({ where: { id: { in: websites } } });
    const siteNames = websites
      .map((id) => brands.find((b) => b.id === id)?.name || id)
      .join(', ');

    const activity = await appendAtsActivity(
      job.workspaceId,
      'Job published across career portals',
      `${job.title} live on: ${siteNames}`,
    );

    res.json({ job, activity });
  }),
);

atsRouter.post(
  '/jobs/:id/close',
  asyncHandler(async (req, res) => {
    const existing = await prisma.job.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Job not found.' });

    const job = await prisma.job.update({
      where: { id: existing.id },
      data: { status: 'Closed' },
    });

    const activity = await appendAtsActivity(
      job.workspaceId,
      'Job posting updated',
      `${job.title} • Closed`,
    );

    res.json({ job, activity });
  }),
);

// Candidates
atsRouter.post(
  '/candidates',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const fullName = String(payload.fullName || '').trim();
    const email = String(payload.email || '').trim().toLowerCase();
    const phone = String(payload.phone || '').trim();
    const workspaceId = String(payload.workspaceId || 'ashoka-internal').trim();

    if (!fullName || !email) {
      return res.status(400).json({ error: 'Candidate full name and email are required.' });
    }

    const nameParts = fullName.split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] || fullName;
    const lastName = nameParts.slice(1).join(' ');
    const initials =
      nameParts
        .slice(0, 2)
        .map((p) => p[0]?.toUpperCase() || '')
        .join('') || 'CN';

    const skills = Array.isArray(payload.skills)
      ? payload.skills.map((s) => String(s).trim()).filter(Boolean)
      : String(payload.skills || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);

    const source = String(payload.source || 'Manual Entry').trim();
    const candidate = await prisma.candidate.create({
      data: {
        id: `cand-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        workspaceId,
        firstName,
        lastName,
        fullName,
        initials,
        email,
        phone,
        currentLocation: String(payload.currentLocation || '').trim(),
        totalExperienceYears: Number(payload.totalExperienceYears) || 0,
        currentTitle: String(payload.currentTitle || '').trim(),
        currentCompany: String(payload.currentCompany || '').trim(),
        education: String(payload.education || '').trim(),
        skills,
        source,
        resumeFileName: String(payload.resumeFileName || '').trim(),
        resumeFileUrl: String(payload.resumeFileUrl || '').trim(),
        resumeSummary: String(payload.resumeSummary || '').trim(),
        resumeUpdatedAt: new Date(),
        tags: [source].filter(Boolean),
      },
    });

    let application = null;
    if (payload.jobId) {
      const job = await prisma.job.findUnique({ where: { id: String(payload.jobId) } });
      if (job) {
        const brand = await prisma.brand.findUnique({ where: { id: job.brandId } });
        const nowIso = new Date().toISOString();
        const appCode = `APP-${Date.now().toString().slice(-6)}`;
        application = await prisma.application.create({
          data: {
            id: `app-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            applicationCode: appCode,
            workspaceId: job.workspaceId,
            candidateId: candidate.id,
            jobId: job.id,
            brandId: job.brandId,
            sourceWebsiteBrandId: job.brandId,
            sourceWebsiteName: brand?.name || source,
            stage: 'Applied',
            status: 'Applied',
            assignedAssessmentIds: [job.customFormId, job.customQuizId].filter(Boolean),
            notes: `Added manually by ${req.user?.fullName || 'HR'} (${source}).`,
            timeline: [
              {
                label: 'Applied',
                status: 'Current',
                date: nowIso,
                note: `Candidate added manually by ${req.user?.fullName || 'HR'} (${source}).`,
              },
            ],
          },
        });
      }
    }

    const activity = await appendAtsActivity(
      workspaceId,
      'Candidate added manually',
      `${candidate.fullName} (${candidate.email}) added by ${req.user?.fullName || 'HR'}`,
    );

    res.status(201).json({ candidate, application, activity });
  }),
);

atsRouter.post(
  '/candidates/:id/notes',
  asyncHandler(async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Note text is required.' });

    const existing = await prisma.candidate.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Candidate not found.' });

    const newNote = {
      id: `note-${Date.now()}`,
      author: req.user.fullName,
      text,
      createdAt: new Date().toISOString(),
    };

    const currentNotes = Array.isArray(existing.hrNotes) ? existing.hrNotes : [];
    const candidate = await prisma.candidate.update({
      where: { id: existing.id },
      data: { hrNotes: [newNote, ...currentNotes] },
    });

    const activity = await appendAtsActivity(
      candidate.workspaceId,
      'HR note added to candidate',
      `${candidate.fullName}: "${text.slice(0, 60)}"`,
    );

    res.status(201).json({ note: newNote, candidate, activity });
  }),
);

atsRouter.post(
  '/candidates/:id/tags',
  asyncHandler(async (req, res) => {
    const cleanTag = String(req.body?.tag || '').trim();
    if (!cleanTag) return res.status(400).json({ error: 'Tag is required.' });

    const existing = await prisma.candidate.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Candidate not found.' });

    const tags = existing.tags || [];
    if (tags.some((t) => t.toLowerCase() === cleanTag.toLowerCase())) {
      return res.json({ candidate: existing });
    }

    const candidate = await prisma.candidate.update({
      where: { id: existing.id },
      data: { tags: [...tags, cleanTag] },
    });

    res.json({ candidate });
  }),
);

atsRouter.delete(
  '/candidates/:id/tags',
  asyncHandler(async (req, res) => {
    const tag = String(req.body?.tag || req.query?.tag || '').trim();
    const existing = await prisma.candidate.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Candidate not found.' });

    const candidate = await prisma.candidate.update({
      where: { id: existing.id },
      data: { tags: (existing.tags || []).filter((t) => t !== tag) },
    });

    res.json({ candidate });
  }),
);

atsRouter.post(
  '/candidates/merge',
  asyncHandler(async (req, res) => {
    const { primaryId, duplicateId } = req.body || {};
    const [primary, duplicate] = await Promise.all([
      prisma.candidate.findUnique({ where: { id: primaryId } }),
      prisma.candidate.findUnique({ where: { id: duplicateId } }),
    ]);

    if (!primary || !duplicate) {
      return res.status(404).json({ error: 'Primary or duplicate candidate not found.' });
    }

    const mergedTags = Array.from(
      new Set(
        [...(primary.tags || []), ...(duplicate.tags || [])].filter(
          (t) => t !== 'Potential Duplicate',
        ),
      ),
    );
    const mergedNotes = [
      ...(Array.isArray(primary.hrNotes) ? primary.hrNotes : []),
      ...(Array.isArray(duplicate.hrNotes) ? duplicate.hrNotes : []),
      {
        id: `note-merge-${Date.now()}`,
        author: req.user.fullName,
        text: `Merged duplicate profile (${duplicate.fullName} / ${duplicate.email}) into this candidate record.`,
        createdAt: new Date().toISOString(),
      },
    ];

    const updatedPrimary = await prisma.$transaction(async (tx) => {
      await tx.application.updateMany({
        where: { candidateId: duplicateId },
        data: { candidateId: primaryId },
      });
      await tx.interview.updateMany({
        where: { candidateId: duplicateId },
        data: { candidateId: primaryId },
      });
      await tx.offer.updateMany({
        where: { candidateId: duplicateId },
        data: { candidateId: primaryId },
      });
      await tx.onboarding.updateMany({
        where: { candidateId: duplicateId },
        data: { candidateId: primaryId },
      });
      await tx.assessmentSubmission.updateMany({
        where: { candidateId: duplicateId },
        data: { candidateId: primaryId },
      });
      await tx.candidate.delete({ where: { id: duplicateId } });
      return tx.candidate.update({
        where: { id: primaryId },
        data: { tags: mergedTags, hrNotes: mergedNotes },
      });
    });

    const activity = await appendAtsActivity(
      primary.workspaceId,
      'Duplicate candidate profiles merged',
      `Merged ${duplicate.fullName} into ${primary.fullName}`,
    );

    res.json({ primary: updatedPrimary, deletedId: duplicateId, activity });
  }),
);

// Applications
atsRouter.patch(
  '/applications/:id/stage',
  asyncHandler(async (req, res) => {
    const { stage, noteText } = req.body || {};
    if (!stage) return res.status(400).json({ error: 'stage is required.' });

    const result = await applyStageChange({
      applicationId: req.params.id,
      newStage: stage,
      noteText,
      actorName: req.user.fullName,
    });
    if (!result) return res.status(404).json({ error: 'Application not found.' });

    res.json(result);
  }),
);

atsRouter.patch(
  '/applications/:id/interview',
  asyncHandler(async (req, res) => {
    const interviewDetails = req.body?.interviewDetails || {};
    const existing = await prisma.application.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Application not found.' });

    const application = await prisma.application.update({
      where: { id: existing.id },
      data: {
        interviewDate: interviewDetails.date
          ? new Date(`${interviewDetails.date}T10:00:00Z`)
          : existing.interviewDate,
        interviewDetails,
      },
    });

    const cand = await prisma.candidate.findUnique({ where: { id: application.candidateId } });
    const activity = await appendAtsActivity(
      application.workspaceId,
      'Interview details updated',
      `${cand?.fullName || 'Candidate'} • ${interviewDetails.date || ''}${interviewDetails.time ? ` (${interviewDetails.time})` : ''}`,
    );

    res.json({ application, activity });
  }),
);

atsRouter.post(
  '/applications/:id/reassign',
  asyncHandler(async (req, res) => {
    const { targetJobId, reason = '' } = req.body || {};
    const [existing, targetJob] = await Promise.all([
      prisma.application.findUnique({ where: { id: req.params.id } }),
      prisma.job.findUnique({ where: { id: targetJobId } }),
    ]);

    if (!existing || !targetJob) {
      return res.status(404).json({ error: 'Application or target job not found.' });
    }

    const oldJob = await prisma.job.findUnique({ where: { id: existing.jobId } });
    const oldJobTitle = oldJob?.title || 'Previous Job';
    const nowIso = new Date().toISOString();
    const prevTimeline = Array.isArray(existing.timeline)
      ? existing.timeline.map((step) => ({ ...step, status: 'Completed' }))
      : [];

    const application = await prisma.application.update({
      where: { id: existing.id },
      data: {
        jobId: targetJob.id,
        brandId: targetJob.brandId,
        stage: 'Shortlisted',
        status: 'Shortlisted',
        notes:
          String(reason).trim() ||
          `Reassigned from ${oldJobTitle} to ${targetJob.title} based on HR screening.`,
        timeline: [
          ...prevTimeline,
          {
            label: `Reassigned to ${targetJob.title}`,
            status: 'Current',
            date: nowIso,
            note: `Moved from ${oldJobTitle} to ${targetJob.title} by ${req.user.fullName}`,
          },
        ],
      },
    });

    const cand = await prisma.candidate.findUnique({ where: { id: application.candidateId } });
    const activity = await appendAtsActivity(
      application.workspaceId,
      'Application moved to suitable job',
      `${cand?.fullName || 'Candidate'}: ${oldJobTitle} → ${targetJob.title}`,
    );
    const notification = await createNotificationLog({
      workspaceId: application.workspaceId,
      applicationId: application.id,
      candidateId: application.candidateId,
      jobId: targetJob.id,
      eventType: 'Candidate Shortlisted',
      channel: 'WhatsApp',
      deliveryStatus: 'Sent',
      messagePreview: `Hi ${cand?.fullName || 'Candidate'}, your profile has been shortlisted for ${targetJob.title}.`,
    });

    res.json({ application, activity, notification });
  }),
);

atsRouter.post(
  '/applications/:id/notes',
  asyncHandler(async (req, res) => {
    const clean = String(req.body?.noteText || '').trim();
    if (!clean) return res.status(400).json({ error: 'Note text is required.' });

    const existing = await prisma.application.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Application not found.' });

    const prefix = existing.notes ? `${existing.notes}\n` : '';
    const application = await prisma.application.update({
      where: { id: existing.id },
      data: { notes: `${prefix}[${req.user.fullName}]: ${clean}` },
    });

    res.json({ application });
  }),
);

atsRouter.post(
  '/applications/:id/assign-assessment',
  asyncHandler(async (req, res) => {
    const { assessmentId } = req.body || {};
    const [app, assessment] = await Promise.all([
      prisma.application.findUnique({ where: { id: req.params.id } }),
      prisma.assessment.findUnique({ where: { id: assessmentId } }),
    ]);

    if (!app || !assessment) {
      return res.status(404).json({ error: 'Application or assessment not found.' });
    }

    const prevAssigned = Array.isArray(app.assignedAssessmentIds)
      ? app.assignedAssessmentIds
      : [];
    const nextAssigned = prevAssigned.includes(assessmentId)
      ? prevAssigned
      : [...prevAssigned, assessmentId];

    const application = await prisma.application.update({
      where: { id: app.id },
      data: { assignedAssessmentIds: nextAssigned },
    });

    const [cand, job] = await Promise.all([
      prisma.candidate.findUnique({ where: { id: app.candidateId } }),
      prisma.job.findUnique({ where: { id: app.jobId } }),
    ]);

    const notification = await createNotificationLog({
      workspaceId: app.workspaceId,
      applicationId: app.id,
      candidateId: app.candidateId,
      jobId: app.jobId,
      eventType: 'Assessment Assigned',
      channel: 'Email',
      deliveryStatus: 'Sent',
      messagePreview: `Assigned "${assessment.title}" to ${cand?.fullName || 'Candidate'} for ${job?.title || 'Role'}.`,
    });

    const activity = await appendAtsActivity(
      app.workspaceId,
      'Assessment assigned to candidate',
      `${assessment.title} assigned to ${app.applicationCode}`,
    );

    res.json({ application, notification, activity });
  }),
);

// Assessments
atsRouter.post(
  '/assessments',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const attachedJobIds = Array.isArray(payload.attachedJobIds) ? payload.attachedJobIds : [];
    const kind = payload.kind || 'Form';

    let assessment;
    if (payload.id) {
      assessment = await prisma.assessment.update({
        where: { id: payload.id },
        data: {
          kind,
          title: String(payload.title || '').trim(),
          description: String(payload.description || '').trim(),
          workspaceId: payload.workspaceId,
          attachedJobIds,
          timeLimitMinutes:
            payload.timeLimitMinutes !== undefined ? Number(payload.timeLimitMinutes) || null : null,
          negativeMarkingEnabled: Boolean(payload.negativeMarkingEnabled),
          negativeMarksPerWrong: Number(payload.negativeMarksPerWrong) || 0,
          questions: Array.isArray(payload.questions) ? payload.questions : [],
        },
      });
    } else {
      assessment = await prisma.assessment.create({
        data: {
          id: `${kind === 'Quiz' ? 'quiz' : 'form'}-${Date.now()}`,
          kind,
          title: String(payload.title || '').trim(),
          description: String(payload.description || '').trim(),
          workspaceId: payload.workspaceId,
          attachedJobIds,
          timeLimitMinutes:
            payload.timeLimitMinutes !== undefined ? Number(payload.timeLimitMinutes) || null : null,
          negativeMarkingEnabled: Boolean(payload.negativeMarkingEnabled),
          negativeMarksPerWrong: Number(payload.negativeMarksPerWrong) || 0,
          questions: Array.isArray(payload.questions) ? payload.questions : [],
        },
      });
    }

    const fieldKey = assessment.kind === 'Quiz' ? 'customQuizId' : 'customFormId';
    await prisma.job.updateMany({
      where: { [fieldKey]: assessment.id, id: { notIn: attachedJobIds } },
      data: { [fieldKey]: null },
    });
    if (attachedJobIds.length > 0) {
      await prisma.job.updateMany({
        where: { id: { in: attachedJobIds } },
        data: { [fieldKey]: assessment.id },
      });
    }

    const activity = await appendAtsActivity(
      assessment.workspaceId,
      `${assessment.kind === 'Quiz' ? 'Quiz' : 'Form'} saved`,
      `${assessment.title} (${Array.isArray(assessment.questions) ? assessment.questions.length : 0} questions)`,
    );

    res.status(payload.id ? 200 : 201).json({ assessment, activity });
  }),
);

atsRouter.delete(
  '/assessments/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.assessment.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Assessment not found.' });

    const fieldKey = existing.kind === 'Quiz' ? 'customQuizId' : 'customFormId';
    await prisma.$transaction([
      prisma.job.updateMany({
        where: { [fieldKey]: existing.id },
        data: { [fieldKey]: null },
      }),
      prisma.assessment.delete({ where: { id: existing.id } }),
    ]);

    res.json({ deletedId: existing.id, kind: existing.kind });
  }),
);

atsRouter.patch(
  '/assessments/submissions/:id/evaluate',
  asyncHandler(async (req, res) => {
    const existing = await prisma.assessmentSubmission.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return res.status(404).json({ error: 'Submission not found.' });

    const { score, maxScore, manualNotes, status = 'Evaluated' } = req.body || {};
    const numericScore = Number(score);
    const numericMax = Number(maxScore) || 10;

    const submission = await prisma.assessmentSubmission.update({
      where: { id: existing.id },
      data: {
        autoScore: Number.isNaN(numericScore) ? existing.autoScore : numericScore,
        maxScore: numericMax,
        scoreDisplay: Number.isNaN(numericScore)
          ? status
          : `${numericScore}/${numericMax} (HR Reviewed)`,
        manualEvaluationStatus: status,
        manualNotes: String(manualNotes || '').trim(),
      },
    });

    const activity = await appendAtsActivity(
      submission.workspaceId,
      'Manual assessment evaluated',
      `${submission.assessmentTitle} • ${submission.scoreDisplay}`,
    );

    res.json({ submission, activity });
  }),
);

// Interviewers (Dynamic Master List)
atsRouter.get(
  '/interviewers',
  asyncHandler(async (_req, res) => {
    const interviewers = await prisma.interviewer.findMany({
      orderBy: { name: 'asc' },
    });
    res.json({ interviewers });
  }),
);

atsRouter.post(
  '/interviewers',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const name = String(payload.name || '').trim();
    const email = String(payload.email || '').trim().toLowerCase();

    if (!name || !email) {
      return res.status(400).json({ error: 'Interviewer name and email are required.' });
    }

    const existing = await prisma.interviewer.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ error: 'An interviewer with this email already exists.' });
    }

    const interviewer = await prisma.interviewer.create({
      data: {
        id: `intv-${Date.now()}`,
        name,
        email,
        phone: String(payload.phone || '').trim(),
        designation: String(payload.designation || '').trim(),
        department: String(payload.department || '').trim(),
        isActive: payload.isActive !== undefined ? Boolean(payload.isActive) : true,
      },
    });

    res.status(201).json({ interviewer });
  }),
);

atsRouter.patch(
  '/interviewers/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.interviewer.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Interviewer not found.' });

    const payload = req.body || {};
    const nextEmail = payload.email
      ? String(payload.email).trim().toLowerCase()
      : existing.email;

    if (nextEmail !== existing.email) {
      const duplicate = await prisma.interviewer.findUnique({ where: { email: nextEmail } });
      if (duplicate) {
        return res.status(409).json({ error: 'Another interviewer already uses this email.' });
      }
    }

    const interviewer = await prisma.interviewer.update({
      where: { id: existing.id },
      data: {
        name: payload.name !== undefined ? String(payload.name).trim() : existing.name,
        email: nextEmail,
        phone: payload.phone !== undefined ? String(payload.phone).trim() : existing.phone,
        designation:
          payload.designation !== undefined
            ? String(payload.designation).trim()
            : existing.designation,
        department:
          payload.department !== undefined
            ? String(payload.department).trim()
            : existing.department,
        isActive:
          payload.isActive !== undefined ? Boolean(payload.isActive) : existing.isActive,
      },
    });

    res.json({ interviewer });
  }),
);

atsRouter.delete(
  '/interviewers/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.interviewer.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Interviewer not found.' });

    await prisma.interviewer.delete({ where: { id: existing.id } });
    res.json({ success: true, id: existing.id });
  }),
);

// Interviews
atsRouter.post(
  '/interviews',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const app = await prisma.application.findUnique({ where: { id: payload.applicationId } });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    let resolvedInterviewerId = payload.interviewerId || null;
    let resolvedInterviewerName = String(payload.interviewer || '').trim();
    let resolvedInterviewerEmail = String(payload.interviewerEmail || '').trim().toLowerCase();

    if (resolvedInterviewerId) {
      const selectedInterviewer = await prisma.interviewer.findUnique({
        where: { id: resolvedInterviewerId },
      });
      if (selectedInterviewer) {
        resolvedInterviewerName = selectedInterviewer.name;
        resolvedInterviewerEmail = selectedInterviewer.email;
      }
    }

    const meetingLink = String(payload.meetingLinkOrLocation || '').trim();
    const existingCount = await prisma.interview.count({ where: { applicationId: app.id } });

    const interview = await prisma.interview.create({
      data: {
        id: `int-${Date.now()}`,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        workspaceId: app.workspaceId,
        round: payload.round,
        interviewerId: resolvedInterviewerId,
        interviewer: resolvedInterviewerName,
        interviewerEmail: resolvedInterviewerEmail,
        date: payload.date,
        time: String(payload.time || '').trim(),
        meetingLinkOrLocation: meetingLink,
        status: 'Scheduled',
      },
    });

    const interviewDetails = {
      date: payload.date,
      time: String(payload.time || '').trim(),
      panel: resolvedInterviewerName,
      interviewerEmail: resolvedInterviewerEmail,
      notes: `${payload.round} — ${meetingLink}`,
    };

    await prisma.application.update({
      where: { id: app.id },
      data: {
        interviewDate: payload.date ? new Date(`${payload.date}T10:00:00Z`) : app.interviewDate,
        interviewDetails,
      },
    });

    const targetStage =
      payload.round === 'Second Round' ? 'Second Round' : 'Scheduled for Interview';
    const stageResult = await applyStageChange({
      applicationId: app.id,
      newStage: targetStage,
      noteText: `${payload.round} scheduled with ${resolvedInterviewerName} on ${payload.date}`,
      actorName: req.user.fullName,
    });

    const [cand, job] = await Promise.all([
      prisma.candidate.findUnique({ where: { id: app.candidateId } }),
      prisma.job.findUnique({ where: { id: app.jobId } }),
    ]);

    const notificationsToReturn = [stageResult?.notification].filter(Boolean);

    // Send actual email invite with meeting link to Candidate
    if (cand?.email) {
      const candMailResult = await sendInterviewInviteToCandidate({
        candidateName: cand.fullName || 'Candidate',
        candidateEmail: cand.email,
        jobTitle: job?.title || 'Role',
        round: payload.round,
        interviewerName: resolvedInterviewerName,
        date: payload.date,
        time: String(payload.time || '').trim(),
        meetingLinkOrLocation: meetingLink,
      });

      const candidateInviteLog = await createNotificationLog({
        workspaceId: app.workspaceId,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        eventType: existingCount > 0 ? 'Interview Rescheduled' : 'Interview Invite (Candidate)',
        channel: 'Email',
        deliveryStatus: candMailResult.sent ? 'Sent' : candMailResult.skipped ? 'Pending' : 'Failed',
        messagePreview: `To: ${cand.fullName || 'Candidate'} <${cand.email}> — ${payload.round} (${job?.title || 'Role'}) on ${payload.date} at ${payload.time}. Link/Location: ${meetingLink}`,
      });
      notificationsToReturn.push(candidateInviteLog);
    }

    // Send actual email invite with meeting link to Interviewer
    if (resolvedInterviewerEmail) {
      const intvMailResult = await sendInterviewInviteToInterviewer({
        interviewerName: resolvedInterviewerName,
        interviewerEmail: resolvedInterviewerEmail,
        candidateName: cand?.fullName || 'Candidate',
        candidateEmail: cand?.email || '',
        candidatePhone: cand?.phone || '',
        jobTitle: job?.title || 'Role',
        round: payload.round,
        date: payload.date,
        time: String(payload.time || '').trim(),
        meetingLinkOrLocation: meetingLink,
      });

      const interviewerNotification = await createNotificationLog({
        workspaceId: app.workspaceId,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        eventType: 'Interview Invite (Interviewer)',
        channel: 'Email',
        deliveryStatus: intvMailResult.sent ? 'Sent' : intvMailResult.skipped ? 'Pending' : 'Failed',
        messagePreview: `To: ${resolvedInterviewerName} <${resolvedInterviewerEmail}> — ${payload.round} with ${cand?.fullName || 'Candidate'} (${job?.title || 'Role'}) on ${payload.date} at ${payload.time}. Link/Location: ${meetingLink}`,
      });
      notificationsToReturn.push(interviewerNotification);
    }

    res.status(201).json({
      interview,
      application: stageResult?.application,
      activities: stageResult?.activity ? [stageResult.activity] : [],
      notifications: notificationsToReturn,
    });
  }),
);

atsRouter.post(
  '/interviews/:id/feedback',
  asyncHandler(async (req, res) => {
    const existing = await prisma.interview.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Interview not found.' });

    const payload = req.body || {};
    const feedback = {
      technicalRating: Number(payload.technicalRating) || 3,
      communicationRating: Number(payload.communicationRating) || 3,
      experienceRating: Number(payload.experienceRating) || 3,
      strengths: String(payload.strengths || '').trim(),
      weaknesses: String(payload.weaknesses || '').trim(),
      notes: String(payload.notes || '').trim(),
      recommendation: payload.recommendation,
      submittedAt: new Date().toISOString(),
    };

    const interview = await prisma.interview.update({
      where: { id: existing.id },
      data: {
        status: 'Completed',
        feedback,
      },
    });

    const nextStage = payload.recommendation === 'Rejected' ? 'Rejected' : 'Interviewed';
    const stageResult = await applyStageChange({
      applicationId: existing.applicationId,
      newStage: nextStage,
      noteText: `${existing.round} feedback: ${payload.recommendation}`,
      actorName: req.user.fullName,
    });

    res.json({
      interview,
      application: stageResult?.application,
      activity: stageResult?.activity,
      notification: stageResult?.notification,
    });
  }),
);

// Selection Decisions
atsRouter.put(
  '/selections/:applicationId',
  asyncHandler(async (req, res) => {
    const { decision, decisionNotes = '' } = req.body || {};
    const app = await prisma.application.findUnique({ where: { id: req.params.applicationId } });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    const selection = await prisma.selection.upsert({
      where: { applicationId: app.id },
      update: {
        decision,
        decisionNotes: String(decisionNotes).trim(),
        decidedBy: req.user.fullName,
        decidedAt: new Date(),
      },
      create: {
        id: `sel-${Date.now()}`,
        applicationId: app.id,
        workspaceId: app.workspaceId,
        decision,
        decisionNotes: String(decisionNotes).trim(),
        decidedBy: req.user.fullName,
        decidedAt: new Date(),
      },
    });

    let stageResult = null;
    let extraActivity = null;
    if (decision === 'Rejected') {
      stageResult = await applyStageChange({
        applicationId: app.id,
        newStage: 'Rejected',
        noteText: decisionNotes || 'Rejected in Selection',
        actorName: req.user.fullName,
      });
    } else if (decision === 'Moved to Offer') {
      stageResult = await applyStageChange({
        applicationId: app.id,
        newStage: 'Offer Letter',
        noteText: decisionNotes || 'Approved and moved to Offer stage',
        actorName: req.user.fullName,
      });
    } else if (decision === 'Approved') {
      extraActivity = await appendAtsActivity(
        app.workspaceId,
        'Candidate approved in Selection',
        `${app.applicationCode} approved by ${req.user.fullName}`,
      );
    }

    res.json({
      selection,
      application: stageResult?.application || null,
      activity: stageResult?.activity || extraActivity,
      notification: stageResult?.notification || null,
    });
  }),
);

// Offers
atsRouter.post(
  '/offers',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const app = await prisma.application.findUnique({ where: { id: payload.applicationId } });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    const [job, cand, count] = await Promise.all([
      prisma.job.findUnique({ where: { id: app.jobId } }),
      prisma.candidate.findUnique({ where: { id: app.candidateId } }),
      prisma.offer.count(),
    ]);

    const nowIso = new Date().toISOString();
    const prefix = app.workspaceId === 'external-franchise' ? 'FRN' : 'INT';
    const offerFileName = String(payload.offerFileName || 'Offer_Letter.pdf').trim();
    const status = payload.status || 'Generated';

    const offer = await prisma.offer.create({
      data: {
        id: `off-${Date.now()}`,
        offerCode: `OFR-${prefix}-${200 + count + 1}`,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        workspaceId: app.workspaceId,
        designation: String(payload.designation || job?.title || 'Offer Role').trim(),
        department: String(payload.department || job?.department || 'Operations').trim(),
        salary: String(payload.salary || job?.salaryRange || 'As per offer letter').trim(),
        joiningDate: payload.joiningDate || '2026-01-15',
        reportingManager: String(payload.reportingManager || req.user.fullName).trim(),
        status,
        offerFileName,
        offerFileSize: String(payload.offerFileSize || ''),
        offerFileType: String(payload.offerFileType || ''),
        offerFileUrl: String(payload.offerFileUrl || ''),
        offerLetterText: String(payload.offerLetterText || '').trim(),
        history: [
          {
            status,
            date: nowIso,
            note: `Offer letter uploaded (${offerFileName}) by ${req.user.fullName}`,
          },
        ],
      },
    });

    let stageResult = null;
    let onboardingResult = null;
    if (status === 'Sent' || status === 'Generated') {
      stageResult = await applyStageChange({
        applicationId: app.id,
        newStage: 'Offer Letter',
        noteText: `Offer ${offer.offerCode} ${status}`,
        actorName: req.user.fullName,
      });
    } else if (status === 'Accepted') {
      stageResult = await applyStageChange({
        applicationId: app.id,
        newStage: 'Onboarding',
        noteText: `Offer ${offer.offerCode} accepted`,
        actorName: req.user.fullName,
      });
      onboardingResult = await ensureOnboardingRecord(app.id, {
        offerId: offer.id,
        joiningDate: offer.joiningDate,
      });
    }

    const offerActivity = await appendAtsActivity(
      app.workspaceId,
      'Offer letter uploaded',
      `${offer.offerCode} • ${cand?.fullName || 'Candidate'} (${offer.offerFileName})`,
    );

    res.status(201).json({
      offer,
      application: stageResult?.application || null,
      onboarding: onboardingResult?.onboarding || null,
      activities: [offerActivity, stageResult?.activity, onboardingResult?.activity].filter(
        Boolean,
      ),
      notifications: [stageResult?.notification, onboardingResult?.notification].filter(Boolean),
    });
  }),
);

atsRouter.patch(
  '/offers/:id/status',
  asyncHandler(async (req, res) => {
    const existing = await prisma.offer.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Offer not found.' });

    const { status: nextStatus, noteText = '' } = req.body || {};
    const nowIso = new Date().toISOString();
    const note =
      String(noteText).trim() || `Offer status updated to ${nextStatus} by ${req.user.fullName}`;
    const prevHistory = Array.isArray(existing.history) ? existing.history : [];

    const offer = await prisma.offer.update({
      where: { id: existing.id },
      data: {
        status: nextStatus,
        history: [...prevHistory, { status: nextStatus, date: nowIso, note }],
      },
    });

    let stageResult = null;
    let onboardingResult = null;
    let acceptNotif = null;

    if (nextStatus === 'Sent' || nextStatus === 'Generated') {
      stageResult = await applyStageChange({
        applicationId: offer.applicationId,
        newStage: 'Offer Letter',
        noteText: `Offer ${offer.offerCode} marked ${nextStatus}`,
        actorName: req.user.fullName,
      });
    } else if (nextStatus === 'Accepted') {
      const cand = await prisma.candidate.findUnique({ where: { id: offer.candidateId } });
      acceptNotif = await createNotificationLog({
        workspaceId: offer.workspaceId,
        applicationId: offer.applicationId,
        candidateId: offer.candidateId,
        jobId: offer.jobId,
        eventType: 'Offer Accepted',
        channel: 'Email',
        deliveryStatus: 'Sent',
        messagePreview: `Offer acceptance confirmed for ${cand?.fullName || 'Candidate'} (${offer.offerCode}).`,
      });
      stageResult = await applyStageChange({
        applicationId: offer.applicationId,
        newStage: 'Onboarding',
        noteText: `Offer ${offer.offerCode} accepted via manual email confirmation`,
        actorName: req.user.fullName,
      });
      onboardingResult = await ensureOnboardingRecord(offer.applicationId, {
        offerId: offer.id,
        joiningDate: offer.joiningDate,
      });
    } else if (nextStatus === 'Declined') {
      stageResult = await applyStageChange({
        applicationId: offer.applicationId,
        newStage: 'Rejected',
        noteText: `Offer ${offer.offerCode} declined by candidate`,
        actorName: req.user.fullName,
      });
    }

    res.json({
      offer,
      application: stageResult?.application || null,
      onboarding: onboardingResult?.onboarding || null,
      activities: [stageResult?.activity, onboardingResult?.activity].filter(Boolean),
      notifications: [acceptNotif, stageResult?.notification, onboardingResult?.notification].filter(
        Boolean,
      ),
    });
  }),
);

// Onboardings
atsRouter.post(
  '/onboardings/ensure',
  asyncHandler(async (req, res) => {
    const { applicationId, offerId = '', joiningDate = '' } = req.body || {};
    const existingOnboarding = await prisma.onboarding.findUnique({
      where: { applicationId },
    });

    if (!existingOnboarding) {
      const acceptedOffer = await prisma.offer.findFirst({
        where: {
          applicationId,
          status: { equals: 'Accepted', mode: 'insensitive' },
        },
      });
      if (!acceptedOffer) {
        return res.status(400).json({
          error: 'Onboarding can only be started after the candidate accepts their offer.',
        });
      }
    }

    const result = await ensureOnboardingRecord(applicationId, { offerId, joiningDate });
    if (!result.onboarding) return res.status(404).json({ error: 'Application not found.' });
    res.json(result);
  }),
);

atsRouter.post(
  '/onboardings/:id/items',
  asyncHandler(async (req, res) => {
    const label = String(req.body?.label || '').trim();
    if (!label) return res.status(400).json({ error: 'Checklist item label is required.' });

    const existing = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Onboarding record not found.' });

    const checklist = Array.isArray(existing.checklist) ? existing.checklist : [];
    const onboarding = await prisma.onboarding.update({
      where: { id: existing.id },
      data: {
        checklist: [
          ...checklist,
          {
            id: `chk-${Date.now()}`,
            label,
            status: 'Pending',
            fileName: '',
            fileUrl: '',
            remarks: '',
            updatedAt: new Date().toISOString(),
          },
        ],
      },
    });

    res.status(201).json({ onboarding });
  }),
);

atsRouter.delete(
  '/onboardings/:id/items/:itemId',
  asyncHandler(async (req, res) => {
    const existing = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Onboarding record not found.' });

    const checklist = Array.isArray(existing.checklist) ? existing.checklist : [];
    const onboarding = await prisma.onboarding.update({
      where: { id: existing.id },
      data: {
        checklist: checklist.filter((item) => item.id !== req.params.itemId),
      },
    });

    res.json({ onboarding });
  }),
);

atsRouter.post(
  '/onboardings/:id/items/:itemId/upload',
  asyncHandler(async (req, res) => {
    const { fileName = '', fileUrl = '' } = req.body || {};
    const existing = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Onboarding record not found.' });

    const nowIso = new Date().toISOString();
    const checklist = Array.isArray(existing.checklist) ? existing.checklist : [];
    const onboarding = await prisma.onboarding.update({
      where: { id: existing.id },
      data: {
        checklist: checklist.map((item) =>
          item.id === req.params.itemId
            ? { ...item, fileName, fileUrl, status: 'Submitted', updatedAt: nowIso }
            : item,
        ),
      },
    });

    res.json({ onboarding });
  }),
);

atsRouter.patch(
  '/onboardings/:id/items/:itemId/status',
  asyncHandler(async (req, res) => {
    const { status, remarks } = req.body || {};
    const existing = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Onboarding record not found.' });

    const nowIso = new Date().toISOString();
    const checklist = Array.isArray(existing.checklist) ? existing.checklist : [];
    const onboarding = await prisma.onboarding.update({
      where: { id: existing.id },
      data: {
        checklist: checklist.map((item) =>
          item.id === req.params.itemId
            ? {
                ...item,
                status: status || item.status,
                remarks: remarks !== undefined ? remarks : item.remarks,
                updatedAt: nowIso,
              }
            : item,
        ),
      },
    });

    res.json({ onboarding });
  }),
);

// Notifications, Templates, Brands & Settings
atsRouter.post(
  '/notifications/send',
  asyncHandler(async (req, res) => {
    const { applicationId, eventType, channel, messagePreview } = req.body || {};
    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      include: { candidate: true, job: true },
    });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    let deliveryStatus = 'Sent';
    if (String(channel || '').toLowerCase() === 'email' && app.candidate?.email) {
      const mailResult = await sendEmail({
        to: app.candidate.email,
        subject: `${eventType || 'Recruitment Update'} — ${app.job?.title || 'Ashoka Group'}`,
        text: messagePreview || `Update regarding your application for ${app.job?.title || 'Ashoka Group'}.`,
        html: `<p>${String(messagePreview || '').replace(/\n/g, '<br/>')}</p>`,
      });
      deliveryStatus = mailResult.sent ? 'Sent' : mailResult.skipped ? 'Pending' : 'Failed';
    }

    const notification = await createNotificationLog({
      workspaceId: app.workspaceId,
      applicationId: app.id,
      candidateId: app.candidateId,
      jobId: app.jobId,
      eventType,
      channel,
      deliveryStatus,
      messagePreview,
    });

    res.status(201).json({ notification });
  }),
);

atsRouter.post(
  '/notifications/:id/retry',
  asyncHandler(async (req, res) => {
    const existing = await prisma.notificationLog.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return res.status(404).json({ error: 'Notification not found.' });

    let deliveryStatus = 'Sent';
    if (String(existing.channel || '').toLowerCase() === 'email') {
      const emailInPreview = existing.messagePreview?.match(/<([^>\s]+@[^>\s]+)>/)?.[1];
      let targetEmail = emailInPreview || '';
      if (!targetEmail && existing.candidateId) {
        const cand = await prisma.candidate.findUnique({
          where: { id: existing.candidateId },
        });
        targetEmail = cand?.email || '';
      }

      if (targetEmail) {
        const mailRes = await sendEmail({
          to: targetEmail,
          subject: `${existing.eventType || 'Recruitment Update'} — Ashoka Group`,
          text: existing.messagePreview || `Notification regarding ${existing.eventType}.`,
          html: `<p>${String(existing.messagePreview || '').replace(/\n/g, '<br/>')}</p>`,
        });
        deliveryStatus = mailRes.sent ? 'Sent' : mailRes.skipped ? 'Pending' : 'Failed';
      }
    }

    const notification = await prisma.notificationLog.update({
      where: { id: req.params.id },
      data: {
        deliveryStatus,
        sentAt: new Date(),
      },
    });
    res.json({ notification });
  }),
);

atsRouter.post(
  '/notifications/mark-read',
  asyncHandler(async (req, res) => {
    const { workspaceId } = req.body || {};
    await prisma.notificationLog.updateMany({
      where: workspaceId ? { workspaceId } : {},
      data: { unread: false },
    });
    res.json({ success: true });
  }),
);

atsRouter.patch(
  '/notifications/templates/:id',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const template = await prisma.notificationTemplate.update({
      where: { id: req.params.id },
      data: {
        subject: payload.subject,
        body: payload.body,
        channel: payload.channel,
        isActive: payload.isActive,
      },
    });
    res.json({ template });
  }),
);

atsRouter.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const existing = await prisma.atsSettings.findUnique({ where: { id: 'default' } });
    const payload = req.body || {};

    const settings = await prisma.atsSettings.upsert({
      where: { id: 'default' },
      update: {
        company: payload.company ?? existing?.company ?? {},
        notificationNumber: payload.notificationNumber ?? existing?.notificationNumber ?? {},
        departments: payload.departments ?? existing?.departments ?? [],
        jobCategories: payload.jobCategories ?? existing?.jobCategories ?? [],
        locations: payload.locations ?? existing?.locations ?? [],
        reportingLocations: payload.reportingLocations ?? existing?.reportingLocations ?? [],
        employmentTypes: payload.employmentTypes ?? existing?.employmentTypes ?? [],
      },
      create: {
        id: 'default',
        company: payload.company || {},
        notificationNumber: payload.notificationNumber || {},
        departments: payload.departments || [],
        jobCategories: payload.jobCategories || [],
        locations: payload.locations || [],
        reportingLocations: payload.reportingLocations || [],
        employmentTypes: payload.employmentTypes || [],
      },
    });

    res.json({ settings });
  }),
);

atsRouter.patch(
  '/brands/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.brand.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Brand not found.' });

    const payload = req.body || {};
    const brand = await prisma.brand.update({
      where: { id: existing.id },
      data: {
        name: payload.name ?? existing.name,
        code: payload.code ?? existing.code,
        category: payload.category ?? existing.category,
        workspaceIds: Array.isArray(payload.workspaceIds)
          ? payload.workspaceIds
          : existing.workspaceIds,
        badgeBg: payload.badgeBg ?? existing.badgeBg,
        badgeText: payload.badgeText ?? existing.badgeText,
        accentColor: payload.accentColor ?? existing.accentColor,
        headquarters: payload.headquarters ?? existing.headquarters,
        websiteDomain: payload.websiteDomain ?? existing.websiteDomain,
        tagline: payload.tagline ?? existing.tagline,
        isActive: payload.isActive !== undefined ? Boolean(payload.isActive) : existing.isActive,
      },
    });

    res.json({ brand });
  }),
);

// Groq AI Screening & Assistant Endpoints
atsRouter.post(
  '/ai/screen/:applicationId',
  asyncHandler(async (req, res) => {
    if (!isGroqConfigured()) {
      return res.status(503).json({
        error: 'AI screening service is not configured on the server.',
      });
    }

    const app = await prisma.application.findUnique({
      where: { id: req.params.applicationId },
      include: { candidate: true, job: true },
    });
    if (!app || !app.candidate || !app.job) {
      return res.status(404).json({ error: 'Application, candidate, or job not found.' });
    }

    const otherJobs = await prisma.job.findMany({
      where: {
        workspaceId: app.workspaceId,
        status: 'Published',
        id: { not: app.jobId },
      },
    });

    // Download & extract actual PDF/DOCX resume text from Cloudinary if available
    let resumeText = '';
    if (app.candidate.resumeFileUrl) {
      resumeText = await extractResumeTextFromUrl(
        app.candidate.resumeFileUrl,
        app.candidate.resumeFileName,
      );
    }

    const rawEval = await analyzeCandidateWithGroq({
      candidate: app.candidate,
      job: app.job,
      otherJobs,
      resumeText,
    });

    const jobById = new Map(otherJobs.map((j) => [j.id, j]));
    const alternativeJobs = (rawEval.alternativeJobs || [])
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
      .slice(0, 3);

    const evaluation = {
      ...rawEval,
      alternativeJobs,
    };

    // Enrich candidate profile with parsed resume fields if empty/incomplete
    const parsedProfile = rawEval.parsedProfile || {};
    let updatedCandidate = app.candidate;
    if (resumeText && Object.keys(parsedProfile).length > 0) {
      updatedCandidate = await prisma.candidate.update({
        where: { id: app.candidate.id },
        data: {
          currentTitle: app.candidate.currentTitle || parsedProfile.currentTitle || '',
          currentCompany: app.candidate.currentCompany || parsedProfile.currentCompany || '',
          totalExperienceYears:
            app.candidate.totalExperienceYears ||
            parsedProfile.totalExperienceYears ||
            0,
          education: app.candidate.education || parsedProfile.education || '',
          currentLocation: app.candidate.currentLocation || parsedProfile.currentLocation || '',
          skills:
            Array.isArray(app.candidate.skills) && app.candidate.skills.length > 0
              ? app.candidate.skills
              : parsedProfile.skills || [],
          resumeSummary: app.candidate.resumeSummary || parsedProfile.resumeSummary || '',
        },
      });
    }

    const updatedApp = await prisma.application.update({
      where: { id: app.id },
      data: {
        screeningScore: evaluation.matchScore,
        screeningAnalysis: evaluation,
      },
    });

    const activity = await appendAtsActivity(
      app.workspaceId,
      'AI screening completed',
      `${app.candidate.fullName} • ${app.job.title} (${evaluation.matchScore}% match)`,
    );

    res.json({
      evaluation,
      application: updatedApp,
      candidate: updatedCandidate,
      activity,
    });
  }),
);

const ATS_PLATFORM_KNOWLEDGE = `You are Asha, the official Ashoka Group ATS & Master App AI Assistant.
Answer user questions clearly, concisely, and step-by-step based on the exact Ashoka Group ATS platform workflows below. If a user asks a general HR/recruiting question (like writing a JD, interview questions, or screening tips), help them practically as well.
FORMATTING RULE: Use plain, clean text with numbered steps (1., 2., 3.) and simple dashes (-) if needed. Do NOT use Markdown asterisks (**, *) or # headings. Never mention any third-party AI model or provider name.

PLATFORM KNOWLEDGE BASE (Ashoka Group ATS & Master App):
1. Workspaces (Ashoka Internal vs External Franchise / Client):
   - Use the "Switch Workspace" dropdown in the top header bar to switch between "Ashoka Internal" and "External Franchise / Client".
   - Jobs, requisitions, candidates, interviews, offers, onboarding, notifications, and reports are strictly separated per workspace.

2. Adding & Publishing a New Job:
   - Go to Recruitment > Jobs & Hiring (Jobs tab).
   - Option A: Click "Create Job" / "Add New Job", fill Job Title, Brand, Department, Location, Employment Type, Experience Range, Salary Range, Required Skills, Description, and optionally attach a Screening Form or MCQ Quiz. Save as Draft or click "Publish".
   - Option B: Go to Manpower Requisitions tab -> Approve a requisition -> click "Create Job from Requisition".
   - Once a job status is "Published", it automatically appears live on connected career websites (TeaMax Cafe /careers/ and Styluxe Salons /careers/).

3. Candidates & Adding Candidates Manually:
   - Candidates appear automatically when they apply on TeaMax Cafe or Styluxe Salons careers pages (name, email, phone, resume, screening answers, quiz).
   - To add a candidate manually: Go to Recruitment > Candidates, click "Add Candidate", fill details, optionally upload a resume (PDF/DOC/DOCX) and link them to an open job, and click "Save Candidate".
   - Click "Preview Resume" anywhere (Candidates, HR Screening, Hiring Pipeline) to view or download the actual uploaded resume.
   - Duplicate candidates in a workspace are flagged automatically and can be merged via "Review Duplicates".

4. HR Screening & AI Analysis:
   - Go to Recruitment > HR Screening (or Candidates Hub).
   - Select a candidate application and click "Run AI Analysis" to get a live match score, relevant/missing skills, role mismatch warning, alternative open jobs, AI summary, and 3 suggested interview questions.
   - HR makes the final decision: Shortlist, Reject, or Move Application to an alternative job.

5. Hiring Pipeline & Selection:
   - Go to Recruitment > Hiring Pipeline.
   - Move candidates across stages: Applied -> Shortlisted -> Scheduled for Interview -> Interviewed -> Second Round -> Offer Letter -> Acceptance -> Onboarding (or Rejected / On Hold).
   - Open "View Details" on any card to update stage, preview resume, add notes, or view timeline.

6. Forms & Assessments (Screening Forms & MCQ Quizzes):
   - Go to Recruitment > Forms & Assessments.
   - Create custom Screening Forms (Short Answer, Paragraph, Multiple Choice, Checkbox, Dropdown) or timed MCQ Quizzes (with marks & optional negative marking) and attach them to jobs. MCQ quizzes from career websites are auto-scored.

7. Interviews & Dynamic Interviewer List:
   - Go to Recruitment > Interviews.
   - Click "Manage Interviewers" to add, edit, or remove interviewers (Name, Email, Designation, Department) once and reuse them anytime.
   - Click "Schedule Interview", select the candidate application, round, interviewer from the dropdown, date, time, and meeting link/location. Both the candidate and the selected interviewer receive email invites with the meeting link.
   - After the interview, click "Submit Feedback" to record Technical, Communication, Experience ratings (1-5) and recommendation.

8. Offers & Onboarding:
   - Go to Recruitment > Offers & Onboarding.
   - Click "Upload Offer", select candidate, upload the offer letter PDF, set joining date/CTC, then mark as Sent -> Accepted (or Declined).
   - Important: Onboarding can ONLY start after the candidate's offer status is marked "Accepted". Marking an offer Accepted automatically creates the Onboarding checklist (or use "Start Candidate Onboarding" for offer-accepted candidates).
   - In Onboarding, upload pre-joining documents, approve/reject items, and add/remove custom checklist items.

9. Notifications & Reports:
   - Top-bar bell icon shows recent workspace notifications (click bell to refresh, click any item to jump to the candidate, or click "Mark read").
   - Recruitment > Notifications lets you view Email/WhatsApp logs, send follow-up notifications, retry failed deliveries, and edit templates.
   - Recruitment > Reports shows hiring funnel metrics and workspace analytics.

10. Master App & My Projects (/master/dashboard, /master/projects, /ats/my-software):
   - My Projects provides full CRUD (Add, Edit, Toggle Active/Inactive, Delete) for Ashoka Group websites/portals.
   - Active projects appear in Master Dashboard and under HR's "My Software" (/ats/my-software) for one-click navigation ("Open Site").
   - Users & Permissions (/master/users) manages employees, roles (Super Admin, HR Manager, HR Executive, Hiring Manager, Interviewer, Franchise Admin/Manager), workspace access, and module permissions.

11. Account & Password Reset:
   - Use "Forgot password?" on the Sign In page to email a 1-hour password reset link to your registered work email.`;

atsRouter.post(
  '/ai/chat',
  asyncHandler(async (req, res) => {
    if (!isGroqConfigured()) {
      return res.status(503).json({
        error: 'AI screening service is not configured on the server.',
      });
    }

    const message = String(req.body?.message || '').trim();
    const context = String(req.body?.context || '').trim();
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];
    if (!message) {
      return res.status(400).json({ error: 'Message is required.' });
    }

    const historyMessages = history
      .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && h.content)
      .map((h) => ({ role: h.role, content: String(h.content).slice(0, 800) }));

    const reply = await callGroqChat({
      messages: [
        { role: 'system', content: ATS_PLATFORM_KNOWLEDGE },
        ...(context ? [{ role: 'system', content: `Current user context: ${context}` }] : []),
        ...historyMessages,
        { role: 'user', content: message },
      ],
      temperature: 0.35,
      maxTokens: 700,
    });

    res.json({ reply, poweredBy: 'Ashoka AI' });
  }),
);
