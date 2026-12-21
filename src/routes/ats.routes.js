import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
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
    notification = await createNotificationLog({
      workspaceId: updatedApp.workspaceId,
      applicationId: updatedApp.id,
      candidateId: updatedApp.candidateId,
      jobId: updatedApp.jobId,
      eventType: mappedEvent,
      channel:
        mappedEvent === 'Candidate Shortlisted' || mappedEvent === 'Onboarding Started'
          ? 'WhatsApp'
          : 'Email',
      deliveryStatus: 'Sent',
      messagePreview: `${mappedEvent} update sent to ${cand?.fullName || 'Candidate'} for ${job?.title || 'Role'}.`,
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

// Interviews
atsRouter.post(
  '/interviews',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const app = await prisma.application.findUnique({ where: { id: payload.applicationId } });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    const existingCount = await prisma.interview.count({ where: { applicationId: app.id } });

    const interview = await prisma.interview.create({
      data: {
        id: `int-${Date.now()}`,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        workspaceId: app.workspaceId,
        round: payload.round,
        interviewer: String(payload.interviewer || '').trim(),
        date: payload.date,
        time: String(payload.time || '').trim(),
        meetingLinkOrLocation: String(payload.meetingLinkOrLocation || '').trim(),
        status: 'Scheduled',
      },
    });

    const interviewDetails = {
      date: payload.date,
      time: String(payload.time || '').trim(),
      panel: String(payload.interviewer || '').trim(),
      notes: `${payload.round} — ${String(payload.meetingLinkOrLocation || '').trim()}`,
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
      noteText: `${payload.round} scheduled with ${String(payload.interviewer || '').trim()} on ${payload.date}`,
      actorName: req.user.fullName,
    });

    let rescheduleNotification = null;
    if (existingCount > 0) {
      const [cand, job] = await Promise.all([
        prisma.candidate.findUnique({ where: { id: app.candidateId } }),
        prisma.job.findUnique({ where: { id: app.jobId } }),
      ]);
      rescheduleNotification = await createNotificationLog({
        workspaceId: app.workspaceId,
        applicationId: app.id,
        candidateId: app.candidateId,
        jobId: app.jobId,
        eventType: 'Interview Rescheduled',
        channel: 'Email',
        deliveryStatus: 'Sent',
        messagePreview: `${payload.round} scheduled for ${cand?.fullName || 'Candidate'} (${job?.title || 'Role'}) on ${payload.date} at ${payload.time}.`,
      });
    }

    res.status(201).json({
      interview,
      application: stageResult?.application,
      activities: stageResult?.activity ? [stageResult.activity] : [],
      notifications: [stageResult?.notification, rescheduleNotification].filter(Boolean),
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
    const app = await prisma.application.findUnique({ where: { id: applicationId } });
    if (!app) return res.status(404).json({ error: 'Application not found.' });

    const notification = await createNotificationLog({
      workspaceId: app.workspaceId,
      applicationId: app.id,
      candidateId: app.candidateId,
      jobId: app.jobId,
      eventType,
      channel,
      deliveryStatus: 'Sent',
      messagePreview,
    });

    res.status(201).json({ notification });
  }),
);

atsRouter.post(
  '/notifications/:id/retry',
  asyncHandler(async (req, res) => {
    const notification = await prisma.notificationLog.update({
      where: { id: req.params.id },
      data: {
        deliveryStatus: 'Sent',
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
