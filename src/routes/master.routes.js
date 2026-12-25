import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireAuth, requireSuperAdmin, sanitizeUser } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import {
  AVATAR_COLORS,
  getDefaultAtsPermissionsForRole,
  getInitials,
  getRoleLabel,
  summarizeAtsModulePermissions,
} from '../utils/helpers.js';
import { sendNewUserWelcomeEmail } from '../utils/mailer.js';

export const masterRouter = Router();

masterRouter.use(requireAuth);

async function appendMasterActivity(user, { action, category, description, targetName }) {
  return prisma.masterActivity.create({
    data: {
      id: `mact-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      action,
      category,
      description,
      actorName: user?.fullName || 'Super Admin',
      actorRole: user?.roleLabel || 'Admin',
      targetName,
      timestamp: new Date(),
    },
  });
}

// Bootstrap all Master App state in one request
masterRouter.get(
  '/bootstrap',
  asyncHandler(async (_req, res) => {
    const [softwareModules, projects, rawEmployees, activities] = await Promise.all([
      prisma.softwareModule.findMany({ orderBy: { id: 'asc' } }),
      prisma.project.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.user.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.masterActivity.findMany({ orderBy: { timestamp: 'desc' }, take: 100 }),
    ]);

    res.json({
      softwareModules,
      projects,
      employees: rawEmployees.map(sanitizeUser),
      activities,
    });
  }),
);

// Projects (My Projects CRUD)
masterRouter.get(
  '/projects',
  asyncHandler(async (_req, res) => {
    const projects = await prisma.project.findMany({ orderBy: { updatedAt: 'desc' } });
    res.json({ projects });
  }),
);

masterRouter.post(
  '/projects',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const cleanName = String(payload.name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Project name is required.' });
    }

    let cleanUrl = String(payload.url || '').trim();
    if (cleanUrl && !/^https?:\/\//i.test(cleanUrl)) {
      cleanUrl = `https://${cleanUrl}`;
    }

    const count = await prisma.project.count();
    const initials = getInitials(cleanName);
    const project = await prisma.project.create({
      data: {
        id: `proj-${Date.now()}`,
        name: cleanName,
        description: String(payload.description || '').trim(),
        url: cleanUrl,
        logoUrl: String(payload.logoUrl || ''),
        logoText: String(payload.logoText || initials).trim().slice(0, 3).toUpperCase(),
        logoBg: payload.logoBg || AVATAR_COLORS[count % AVATAR_COLORS.length],
        status: payload.status || 'Active',
        updatedAt: new Date(),
        updatedBy: req.user.fullName,
      },
    });

    const activity = await appendMasterActivity(req.user, {
      action: 'Project added',
      category: 'Project',
      description: `Added project "${project.name}" (${project.status}) to My Projects.`,
      targetName: project.name,
    });

    res.status(201).json({ project, activity });
  }),
);

masterRouter.patch(
  '/projects/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.project.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Project not found.' });

    const payload = req.body || {};
    const nextName = payload.name !== undefined ? String(payload.name).trim() : existing.name;
    let nextUrl = existing.url;
    if (payload.url !== undefined) {
      nextUrl = String(payload.url || '').trim();
      if (nextUrl && !/^https?:\/\//i.test(nextUrl)) {
        nextUrl = `https://${nextUrl}`;
      }
    }

    const project = await prisma.project.update({
      where: { id: existing.id },
      data: {
        name: nextName,
        description:
          payload.description !== undefined
            ? String(payload.description).trim()
            : existing.description,
        url: nextUrl,
        logoUrl: payload.logoUrl !== undefined ? String(payload.logoUrl) : existing.logoUrl,
        logoText:
          payload.logoText !== undefined
            ? String(payload.logoText).trim().slice(0, 3).toUpperCase() || getInitials(nextName)
            : existing.logoText,
        status: payload.status || existing.status,
        updatedAt: new Date(),
        updatedBy: req.user.fullName,
      },
    });

    const activity = await appendMasterActivity(req.user, {
      action: 'Project updated',
      category: 'Project',
      description: `Updated "${project.name}" (${project.status}) in My Projects.`,
      targetName: project.name,
    });

    res.json({ project, activity });
  }),
);

masterRouter.post(
  '/projects/:id/toggle-status',
  asyncHandler(async (req, res) => {
    const existing = await prisma.project.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Project not found.' });

    const nextStatus =
      String(existing.status || '').toUpperCase() === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const project = await prisma.project.update({
      where: { id: existing.id },
      data: { status: nextStatus, updatedAt: new Date(), updatedBy: req.user.fullName },
    });

    const activity = await appendMasterActivity(req.user, {
      action: 'Project status changed',
      category: 'Project',
      description: `Marked "${project.name}" as ${project.status}.`,
      targetName: project.name,
    });

    res.json({ project, activity });
  }),
);

masterRouter.delete(
  '/projects/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.project.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Project not found.' });

    await prisma.project.delete({ where: { id: existing.id } });

    const activity = await appendMasterActivity(req.user, {
      action: 'Project removed',
      category: 'Project',
      description: `Deleted project "${existing.name}" from My Projects.`,
      targetName: existing.name,
    });

    res.json({ deletedId: existing.id, activity });
  }),
);

// Software Modules
masterRouter.post(
  '/modules',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const name = String(payload.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Module name is required.' });

    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    const moduleRecord = await prisma.softwareModule.create({
      data: {
        id: `mod-${Date.now()}`,
        key: slug || `mod-${Date.now()}`,
        name,
        description: String(payload.description || '').trim(),
        url: String(payload.url || '').trim(),
        isInternalRoute: false,
        icon: payload.icon || 'Layers',
        status: payload.status || 'Active',
        category: payload.category || 'Operations',
        updatedAt: new Date(),
        updatedBy: req.user.fullName,
      },
    });

    res.status(201).json({ module: moduleRecord });
  }),
);

masterRouter.patch(
  '/modules/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.softwareModule.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Module not found.' });

    const payload = req.body || {};
    const moduleRecord = await prisma.softwareModule.update({
      where: { id: existing.id },
      data: {
        name: payload.name !== undefined ? String(payload.name).trim() : existing.name,
        description:
          payload.description !== undefined
            ? String(payload.description).trim()
            : existing.description,
        url: payload.url !== undefined ? String(payload.url).trim() : existing.url,
        icon: payload.icon || existing.icon,
        status: payload.status || existing.status,
        category: payload.category || existing.category,
        updatedAt: new Date(),
        updatedBy: req.user.fullName,
      },
    });

    res.json({ module: moduleRecord });
  }),
);

masterRouter.post(
  '/modules/:id/toggle-status',
  asyncHandler(async (req, res) => {
    const existing = await prisma.softwareModule.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Module not found.' });

    const moduleRecord = await prisma.softwareModule.update({
      where: { id: existing.id },
      data: {
        status: existing.status === 'Active' ? 'Inactive' : 'Active',
        updatedAt: new Date(),
        updatedBy: req.user.fullName,
      },
    });

    res.json({ module: moduleRecord });
  }),
);

masterRouter.delete(
  '/modules/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    await prisma.softwareModule.delete({ where: { id: req.params.id } });
    res.json({ deletedId: req.params.id });
  }),
);

// Employees (ATS Users)
masterRouter.post(
  '/employees',
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const cleanName = String(payload.fullName || '').trim();
    const cleanEmail = String(payload.email || '').trim().toLowerCase();

    if (!cleanName || !cleanEmail) {
      return res.status(400).json({ error: 'Full name and email are required.' });
    }

    const parts = cleanName.split(/\s+/);
    const role = payload.role || 'hr_executive';
    const workspaceIds =
      Array.isArray(payload.workspaceIds) && payload.workspaceIds.length > 0
        ? payload.workspaceIds
        : ['ashoka-internal'];
    const atsPermissions = payload.atsPermissions || getDefaultAtsPermissionsForRole(role);
    const count = await prisma.user.count();
    const generatedSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const temporaryPassword = String(payload.password || '').trim() || `Ashoka@${generatedSuffix}`;
    const defaultPasswordHash = await bcrypt.hash(temporaryPassword, 10);

    const created = await prisma.user.create({
      data: {
        id: `usr-${Date.now()}`,
        firstName: parts[0] || 'Ashoka',
        lastName: parts.slice(1).join(' ') || 'Employee',
        fullName: cleanName,
        initials: getInitials(cleanName),
        email: cleanEmail,
        passwordHash: defaultPasswordHash,
        phone: String(payload.phone || '').trim() || '+91 98201 00000',
        role,
        roleLabel: getRoleLabel(role),
        designation: String(payload.designation || '').trim() || getRoleLabel(role),
        department: String(payload.department || '').trim() || 'Human Resources',
        employeeType: 'Ashoka Group Employee',
        assignedProject: 'ATS',
        workspaceIds,
        defaultWorkspaceId: workspaceIds[0],
        defaultRoute:
          String(role).toUpperCase() === 'SUPER_ADMIN' ? '/master/dashboard' : '/ats/dashboard',
        atsPermissions,
        modulePermissions: {
          ats: summarizeAtsModulePermissions(atsPermissions),
        },
        status: 'Active',
        avatarBg: AVATAR_COLORS[count % AVATAR_COLORS.length],
      },
    });

    const originHeader = String(req.headers.origin || '').trim().replace(/\/+$/, '');
    const fallbackClient = (
      process.env.ATS_APP_URL ||
      process.env.CLIENT_URL ||
      'http://localhost:5173'
    )
      .split(',')[0]
      .trim()
      .replace(/\/+$/, '');
    const loginUrl = `${originHeader || fallbackClient}/login`;

    const mailResult = await sendNewUserWelcomeEmail({
      fullName: created.fullName,
      email: created.email,
      roleLabel: created.roleLabel,
      temporaryPassword,
      loginUrl,
      invitedBy: req.user?.fullName || 'Super Admin',
    });

    const employee = sanitizeUser(created);
    const activity = await appendMasterActivity(req.user, {
      action: 'ATS employee created',
      category: 'Employee',
      description: `Created ${employee.fullName} (${employee.email}) as ${employee.roleLabel}.${mailResult.sent ? ' Welcome email with temporary password sent.' : ''}`,
      targetName: employee.fullName,
    });

    res.status(201).json({
      employee,
      activity,
      emailSent: Boolean(mailResult.sent),
    });
  }),
);

masterRouter.patch(
  '/employees/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    const payload = req.body || {};
    const cleanName = String(payload.fullName || existing.fullName).trim();
    const parts = cleanName.split(/\s+/);
    const nextWorkspaces =
      Array.isArray(payload.workspaceIds) && payload.workspaceIds.length > 0
        ? payload.workspaceIds
        : existing.workspaceIds;
    const nextRole = payload.role || existing.role;
    const nextAtsPerms =
      payload.atsPermissions ||
      existing.atsPermissions ||
      getDefaultAtsPermissionsForRole(nextRole);

    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: {
        firstName: parts[0] || existing.firstName,
        lastName: parts.slice(1).join(' ') || '',
        fullName: cleanName,
        initials: getInitials(cleanName),
        email: payload.email ? String(payload.email).trim().toLowerCase() : existing.email,
        phone: payload.phone !== undefined ? String(payload.phone).trim() : existing.phone,
        designation:
          payload.designation !== undefined
            ? String(payload.designation).trim()
            : existing.designation,
        department:
          payload.department !== undefined
            ? String(payload.department).trim()
            : existing.department,
        role: nextRole,
        roleLabel: getRoleLabel(nextRole),
        workspaceIds: nextWorkspaces,
        defaultWorkspaceId: nextWorkspaces.includes(existing.defaultWorkspaceId)
          ? existing.defaultWorkspaceId
          : nextWorkspaces[0],
        atsPermissions: nextAtsPerms,
        modulePermissions: {
          ats: summarizeAtsModulePermissions(nextAtsPerms),
        },
      },
    });

    const employee = sanitizeUser(updated);
    const activity = await appendMasterActivity(req.user, {
      action: 'ATS permissions updated',
      category: 'Permission',
      description: `Updated ATS role (${employee.roleLabel}) and module permissions for ${employee.fullName}.`,
      targetName: employee.fullName,
    });

    res.json({ employee, activity });
  }),
);

masterRouter.patch(
  '/employees/:id/permissions',
  asyncHandler(async (req, res) => {
    const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    const { workspaceIds, atsPermissions, role } = req.body || {};
    const nextWorkspaces =
      Array.isArray(workspaceIds) && workspaceIds.length > 0
        ? workspaceIds
        : existing.workspaceIds;
    const nextRole = role || existing.role;
    const nextAtsPerms = atsPermissions || existing.atsPermissions || {};

    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: {
        role: nextRole,
        roleLabel: getRoleLabel(nextRole),
        workspaceIds: nextWorkspaces,
        defaultWorkspaceId: nextWorkspaces.includes(existing.defaultWorkspaceId)
          ? existing.defaultWorkspaceId
          : nextWorkspaces[0],
        atsPermissions: nextAtsPerms,
        modulePermissions: {
          ats: summarizeAtsModulePermissions(nextAtsPerms),
        },
      },
    });

    const employee = sanitizeUser(updated);
    const activity = await appendMasterActivity(req.user, {
      action: 'ATS module permissions changed',
      category: 'Permission',
      description: `Updated ATS permissions and workspace access for ${employee.fullName}.`,
      targetName: employee.fullName,
    });

    res.json({ employee, activity });
  }),
);

masterRouter.post(
  '/employees/:id/toggle-status',
  asyncHandler(async (req, res) => {
    const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    const nextStatus =
      String(existing.status || '').toUpperCase() === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: { status: nextStatus },
    });

    const employee = sanitizeUser(updated);
    const activity = await appendMasterActivity(req.user, {
      action: nextStatus === 'Active' ? 'Employee activated' : 'Employee deactivated',
      category: 'Employee',
      description: `${nextStatus === 'Active' ? 'Activated' : 'Deactivated'} ATS employee account for ${employee.fullName}.`,
      targetName: employee.fullName,
    });

    res.json({ employee, activity });
  }),
);

masterRouter.delete(
  '/employees/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    if (req.user.id === req.params.id) {
      return res.status(400).json({ error: 'You cannot delete your own Super Admin account.' });
    }

    const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    await prisma.user.delete({ where: { id: existing.id } });

    const activity = await appendMasterActivity(req.user, {
      action: 'Employee removed',
      category: 'Employee',
      description: `Deleted ATS employee record for ${existing.fullName} (Super Admin exclusive action).`,
      targetName: existing.fullName,
    });

    res.json({ deletedId: existing.id, activity });
  }),
);
