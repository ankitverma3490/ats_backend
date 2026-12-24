import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireAuth, sanitizeUser, signAuthToken } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { sendEmail } from '../utils/mailer.js';
import {
  getDefaultAtsPermissionsForRole,
  getInitials,
  getRoleLabel,
  summarizeAtsModulePermissions,
} from '../utils/helpers.js';

export const authRouter = Router();

// Public list of demo users (email, fullName, roleLabel, workspaceIds) for quick-fill buttons on LoginPage
authRouter.get(
  '/demo-accounts',
  asyncHandler(async (_req, res) => {
    const users = await prisma.user.findMany({
      where: { status: 'Active' },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        roleLabel: true,
        workspaceIds: true,
      },
      orderBy: { createdAt: 'asc' },
      take: 6,
    });
    res.json({ users });
  }),
);

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '').trim();

    if (!email || !password) {
      return res
        .status(400)
        .json({ error: 'Please enter both your email address and password.' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(401).json({ error: 'Invalid email address or password.' });
    }

    if (user.status === 'Inactive') {
      return res.status(403).json({
        error: 'This employee account is currently inactive. Please contact your Super Admin.',
      });
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Invalid email address or password.' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        status: user.status === 'Invited' ? 'Active' : user.status,
      },
    });

    const token = signAuthToken(updatedUser);
    const safeUser = sanitizeUser(updatedUser);

    return res.json({
      token,
      user: safeUser,
      redirectTo: safeUser.defaultRoute || '/ats/dashboard',
    });
  }),
);

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ user: req.user });
  }),
);

authRouter.get(
  '/invitations/:token',
  asyncHandler(async (req, res) => {
    const invitation = await prisma.invitation.findUnique({
      where: { token: req.params.token },
    });
    if (!invitation) {
      return res.status(404).json({ error: 'Invitation link is invalid or has expired.' });
    }
    res.json({ invitation });
  }),
);

authRouter.post(
  '/accept-invitation',
  asyncHandler(async (req, res) => {
    const { token, fullName, email, password, role, roleLabel, workspaceIds } = req.body || {};

    let invitation = null;
    if (token) {
      invitation = await prisma.invitation.findUnique({ where: { token } });
    }

    const cleanEmail = String(email || invitation?.email || '').trim().toLowerCase();
    const cleanName = String(fullName || invitation?.fullName || 'Invited HR User').trim();
    const cleanPassword = String(password || 'Ashoka@123').trim();

    if (!cleanEmail) {
      return res.status(400).json({ error: 'Email address is required.' });
    }

    const assignedRole = role || invitation?.role || 'hr_executive';
    const assignedWorkspaces =
      Array.isArray(workspaceIds) && workspaceIds.length > 0
        ? workspaceIds
        : invitation?.workspaceIds?.length
          ? invitation.workspaceIds
          : ['ashoka-internal'];

    const parts = cleanName.split(/\s+/);
    const passwordHash = await bcrypt.hash(cleanPassword, 10);
    const atsPermissions = getDefaultAtsPermissionsForRole(assignedRole);

    const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
    let user;
    if (existing) {
      user = await prisma.user.update({
        where: { id: existing.id },
        data: {
          firstName: parts[0] || existing.firstName,
          lastName: parts.slice(1).join(' ') || '',
          fullName: cleanName,
          initials: getInitials(cleanName),
          passwordHash,
          status: 'Active',
          lastLoginAt: new Date(),
        },
      });
    } else {
      user = await prisma.user.create({
        data: {
          id: `usr-invited-${Date.now()}`,
          firstName: parts[0] || 'Ashoka',
          lastName: parts.slice(1).join(' ') || 'Member',
          fullName: cleanName,
          initials: getInitials(cleanName),
          email: cleanEmail,
          passwordHash,
          phone: '+91 98201 88100',
          role: assignedRole,
          roleLabel: roleLabel || invitation?.roleLabel || getRoleLabel(assignedRole),
          designation: roleLabel || getRoleLabel(assignedRole),
          department: 'Ashoka Group HR',
          employeeType: 'Ashoka Group Employee',
          assignedProject: 'ATS',
          workspaceIds: assignedWorkspaces,
          defaultWorkspaceId: assignedWorkspaces[0],
          defaultRoute: '/ats/dashboard',
          atsPermissions,
          modulePermissions: {
            ats: summarizeAtsModulePermissions(atsPermissions),
          },
          status: 'Active',
          avatarBg: '#236B57',
          lastLoginAt: new Date(),
        },
      });
    }

    if (invitation) {
      await prisma.invitation.update({
        where: { id: invitation.id },
        data: { acceptedAt: new Date() },
      });
    }

    const authToken = signAuthToken(user);
    return res.status(201).json({
      token: authToken,
      user: sanitizeUser(user),
      redirectTo: user.defaultRoute || '/ats/dashboard',
    });
  }),
);

authRouter.post(
  '/forgot-password',
  asyncHandler(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Please provide your work email address.' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      const resetToken = crypto.randomBytes(24).toString('hex');
      const resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000);
      await prisma.user.update({
        where: { id: user.id },
        data: { resetToken, resetTokenExpiry },
      });

      const originHeader = String(req.headers.origin || '').trim().replace(/\/+$/, '');
      const fallbackClient = (process.env.CLIENT_URL || 'http://localhost:5173')
        .split(',')[0]
        .trim()
        .replace(/\/+$/, '');
      const baseUrl = originHeader || fallbackClient;
      const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}&email=${encodeURIComponent(email)}`;

      const mailRes = await sendEmail({
        to: email,
        subject: 'Reset Your Password — Ashoka Group ATS',
        text: `Hi ${user.fullName || 'Team Member'},\n\nWe received a request to reset your Ashoka Group ATS password.\n\nReset Link (valid for 1 hour):\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.\n\nRegards,\nAshoka Group HR`,
        html: `
          <div style="font-family:Arial,Helvetica,sans-serif;background:#F4F7F6;padding:24px;color:#172B40;">
            <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #E2E8F0;">
              <div style="background:#172B40;color:#ffffff;padding:18px 24px;">
                <div style="font-size:12px;letter-spacing:0.6px;text-transform:uppercase;color:#A7F3D0;">Ashoka Group ATS</div>
                <h2 style="margin:6px 0 0;font-size:18px;">Password Reset Request</h2>
              </div>
              <div style="padding:24px;font-size:14px;line-height:1.6;">
                <p>Hi <strong>${user.fullName || 'Team Member'}</strong>,</p>
                <p>Click the button below to reset your password. This link is valid for <strong>1 hour</strong>.</p>
                <p style="margin:22px 0;">
                  <a href="${resetUrl}" style="display:inline-block;background:#236B57;color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;">
                    Reset Password
                  </a>
                </p>
                <p style="font-size:12px;color:#64748B;word-break:break-all;">Or copy this link: ${resetUrl}</p>
              </div>
            </div>
          </div>
        `,
      });

      return res.json({
        success: true,
        emailSent: Boolean(mailRes.sent),
        message: mailRes.sent
          ? 'Password reset link has been sent to your email address.'
          : 'Password reset link prepared. Use the button below to reset your password.',
        resetToken: !mailRes.sent || process.env.NODE_ENV !== 'production' ? resetToken : undefined,
      });
    }

    return res.json({
      success: true,
      emailSent: false,
      message: 'If an account matches this email, password reset instructions have been sent.',
    });
  }),
);

authRouter.post(
  '/reset-password',
  asyncHandler(async (req, res) => {
    const { token, email, newPassword } = req.body || {};
    if (!newPassword || String(newPassword).trim().length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    let user = null;
    if (token) {
      user = await prisma.user.findFirst({
        where: {
          resetToken: token,
          resetTokenExpiry: { gt: new Date() },
        },
      });
    } else if (email) {
      user = await prisma.user.findUnique({
        where: { email: String(email).trim().toLowerCase() },
      });
    }

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired password reset request.' });
    }

    const passwordHash = await bcrypt.hash(String(newPassword).trim(), 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash, resetToken: null, resetTokenExpiry: null },
    });

    return res.json({ success: true, message: 'Password has been updated successfully.' });
  }),
);
