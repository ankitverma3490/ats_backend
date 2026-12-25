import nodemailer from 'nodemailer';

let cachedTransporter = null;

export function isSmtpConfigured() {
  return Boolean(
    process.env.RESEND_API_KEY ||
      process.env.BREVO_API_KEY ||
      (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
  );
}

export function isRealEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return false;
  if (clean.endsWith('@career-portal.local')) return false;
  return true;
}

function getTransporter() {
  if (!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)) {
    return null;
  }
  if (cachedTransporter) return cachedTransporter;

  const port = Number(process.env.SMTP_PORT || 465);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
      : port === 465;

  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    family: 4,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  return cachedTransporter;
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatLinkHtml(meetingLinkOrLocation = '') {
  const trimmed = String(meetingLinkOrLocation || '').trim();
  if (!trimmed) return '<span>To be shared</span>';
  if (/^https?:\/\//i.test(trimmed)) {
    const safe = escapeHtml(trimmed);
    return `<a href="${safe}" style="color:#236B57;font-weight:600;text-decoration:underline;">${safe}</a>`;
  }
  return `<span>${escapeHtml(trimmed)}</span>`;
}

function wrapEmailLayout(title, bodyHtml) {
  return `
    <div style="font-family:Arial,Helvetica,sans-serif;background:#F4F7F6;padding:24px;color:#172B40;">
      <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #E2E8F0;">
        <div style="background:#172B40;color:#ffffff;padding:18px 24px;">
          <div style="font-size:12px;letter-spacing:0.6px;text-transform:uppercase;color:#A7F3D0;">Ashoka Group Recruitment</div>
          <h2 style="margin:6px 0 0;font-size:18px;font-weight:700;">${escapeHtml(title)}</h2>
        </div>
        <div style="padding:24px;font-size:14px;line-height:1.6;">
          ${bodyHtml}
        </div>
        <div style="background:#F8FAFC;padding:14px 24px;font-size:12px;color:#64748B;border-top:1px solid #E2E8F0;">
          Sent via Ashoka Group ATS • Please do not reply to automated notifications unless instructed.
        </div>
      </div>
    </div>
  `;
}

export async function sendEmail({ to, subject, text, html }) {
  if (!isRealEmail(to)) {
    return { sent: false, skipped: true, error: 'Invalid or placeholder recipient email.' };
  }

  const recipient = String(to).trim();

  // 1. Prefer Resend HTTP API (HTTPS port 443 — never blocked on Railway)
  if (process.env.RESEND_API_KEY) {
    try {
      const from =
        process.env.RESEND_FROM ||
        process.env.SMTP_FROM ||
        'Ashoka Group HR <onboarding@resend.dev>';
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to: [recipient], subject, text, html }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || `Resend error (${res.status})`);
      }
      return { sent: true, messageId: data.id, provider: 'resend' };
    } catch (err) {
      console.error(`Resend email failed for ${recipient}:`, err.message);
      return { sent: false, error: err.message, provider: 'resend' };
    }
  }

  // 2. Or Brevo HTTP API (HTTPS port 443 — free 300 emails/day, works on Railway)
  if (process.env.BREVO_API_KEY) {
    try {
      const senderEmail =
        process.env.BREVO_SENDER_EMAIL || process.env.SMTP_USER || 'hr@ashokagroup.com';
      const senderName = process.env.BREVO_SENDER_NAME || 'Ashoka Group HR';
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': process.env.BREVO_API_KEY.trim(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: senderName, email: senderEmail },
          to: [{ email: recipient }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || `Brevo error (${res.status})`);
      }
      return { sent: true, messageId: data.messageId, provider: 'brevo' };
    } catch (err) {
      console.error(`Brevo email failed for ${recipient}:`, err.message);
      return { sent: false, error: err.message, provider: 'brevo' };
    }
  }

  // 3. Fallback to SMTP (Nodemailer)
  const transporter = getTransporter();
  if (!transporter) {
    return { sent: false, skipped: true, error: 'Email provider is not configured.' };
  }

  try {
    const from =
      process.env.SMTP_FROM || `Ashoka Group HR <${process.env.SMTP_USER}>`;
    const info = await transporter.sendMail({
      from,
      to: recipient,
      subject,
      text,
      html,
    });
    return { sent: true, messageId: info.messageId, provider: 'smtp' };
  } catch (err) {
    console.error(`Failed to send email to ${recipient}:`, err.message);
    return { sent: false, error: err.message, provider: 'smtp' };
  }
}

export async function sendApplicationReceivedEmail({
  candidateName,
  candidateEmail,
  jobTitle,
  brandName = 'TeaMax Cafe',
  applicationCode,
}) {
  const subject = `Application Received — ${jobTitle} (${brandName})`;
  const text = `Hi ${candidateName},\n\nThank you for applying for the ${jobTitle} role at ${brandName} (Ashoka Group).\nYour Application ID is: ${applicationCode}.\n\nOur hiring team will review your profile and get back to you shortly.\n\nWarm regards,\nAshoka Group HR Team`;
  const html = wrapEmailLayout(
    'Application Received',
    `
      <p>Hi <strong>${escapeHtml(candidateName)}</strong>,</p>
      <p>Thank you for applying for the <strong>${escapeHtml(jobTitle)}</strong> position at <strong>${escapeHtml(brandName)}</strong> (Ashoka Group).</p>
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;padding:12px 16px;margin:16px 0;">
        <strong>Application Reference:</strong> ${escapeHtml(applicationCode)}
      </div>
      <p>Our recruitment team is reviewing your application and will reach out with next steps shortly.</p>
      <p style="margin-top:20px;">Warm regards,<br/><strong>Ashoka Group HR Team</strong></p>
    `,
  );
  return sendEmail({ to: candidateEmail, subject, text, html });
}

export async function sendInterviewInviteToCandidate({
  candidateName,
  candidateEmail,
  jobTitle,
  round,
  interviewerName,
  date,
  time,
  meetingLinkOrLocation,
}) {
  const subject = `Interview Scheduled: ${round} — ${jobTitle} | Ashoka Group`;
  const text = `Hi ${candidateName},\n\nYour ${round} interview for ${jobTitle} has been scheduled.\n\nDate: ${date}\nTime: ${time}\nInterviewer / Panel: ${interviewerName}\nMeeting Link / Location: ${meetingLinkOrLocation}\n\nBest regards,\nAshoka Group HR Team`;
  const html = wrapEmailLayout(
    `Interview Scheduled — ${round}`,
    `
      <p>Hi <strong>${escapeHtml(candidateName)}</strong>,</p>
      <p>Your <strong>${escapeHtml(round)}</strong> interview for <strong>${escapeHtml(jobTitle)}</strong> has been scheduled. Please find the details below:</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <tr><td style="padding:8px 0;color:#64748B;width:160px;">Role</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(jobTitle)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Interview Round</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(round)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Date &amp; Time</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(date)} at ${escapeHtml(time)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Interviewer</td><td style="padding:8px 0;">${escapeHtml(interviewerName)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Link / Location</td><td style="padding:8px 0;">${formatLinkHtml(meetingLinkOrLocation)}</td></tr>
      </table>
      <p>Please join 5 minutes before the scheduled time. Good luck!</p>
      <p style="margin-top:20px;">Best regards,<br/><strong>Ashoka Group HR Team</strong></p>
    `,
  );
  return sendEmail({ to: candidateEmail, subject, text, html });
}

export async function sendInterviewInviteToInterviewer({
  interviewerName,
  interviewerEmail,
  candidateName,
  candidateEmail,
  candidatePhone,
  jobTitle,
  round,
  date,
  time,
  meetingLinkOrLocation,
}) {
  const subject = `Interview Panel Invite: ${candidateName} — ${jobTitle} (${round})`;
  const text = `Hi ${interviewerName},\n\nYou have been assigned to conduct a ${round} interview.\n\nCandidate: ${candidateName}\nCandidate Contact: ${candidateEmail || ''} ${candidatePhone ? `| ${candidatePhone}` : ''}\nRole: ${jobTitle}\nDate: ${date}\nTime: ${time}\nMeeting Link / Location: ${meetingLinkOrLocation}\n\nPlease submit your feedback in the Ashoka Group ATS after the interview.\n\nRegards,\nAshoka Group HR Team`;
  const html = wrapEmailLayout(
    `Interview Panel Assignment — ${round}`,
    `
      <p>Hi <strong>${escapeHtml(interviewerName)}</strong>,</p>
      <p>You have been scheduled to conduct a <strong>${escapeHtml(round)}</strong> interview for <strong>${escapeHtml(jobTitle)}</strong>.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <tr><td style="padding:8px 0;color:#64748B;width:160px;">Candidate</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(candidateName)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Candidate Contact</td><td style="padding:8px 0;">${escapeHtml(candidateEmail || '—')}${candidatePhone ? ` &middot; ${escapeHtml(candidatePhone)}` : ''}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Role</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(jobTitle)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Date &amp; Time</td><td style="padding:8px 0;font-weight:600;">${escapeHtml(date)} at ${escapeHtml(time)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748B;">Link / Location</td><td style="padding:8px 0;">${formatLinkHtml(meetingLinkOrLocation)}</td></tr>
      </table>
      <p>Please log into the Ashoka Group ATS after the session to submit your scorecard and recommendation.</p>
      <p style="margin-top:20px;">Regards,<br/><strong>Ashoka Group HR Team</strong></p>
    `,
  );
  return sendEmail({ to: interviewerEmail, subject, text, html });
}

export async function sendNewUserWelcomeEmail({
  fullName,
  email,
  roleLabel,
  temporaryPassword,
  loginUrl,
  invitedBy = 'Super Admin',
}) {
  const subject = `Welcome to Ashoka Group ATS — Your Login Credentials`;
  const text = `Hi ${fullName},\n\nAn account has been created for you on Ashoka Group ATS by ${invitedBy}.\n\nRole: ${roleLabel}\nLogin URL: ${loginUrl}\nEmail: ${email}\nTemporary Password: ${temporaryPassword}\n\nPlease sign in using the link above and update your password.\n\nWarm regards,\nAshoka Group HR Team`;
  const html = wrapEmailLayout(
    'Welcome to Ashoka Group ATS',
    `
      <p>Hi <strong>${escapeHtml(fullName)}</strong>,</p>
      <p>Your account on <strong>Ashoka Group ATS</strong> has been created by <strong>${escapeHtml(invitedBy)}</strong> with the role <strong>${escapeHtml(roleLabel)}</strong>.</p>
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;padding:14px 16px;margin:16px 0;">
        <div style="margin-bottom:6px;"><strong>Login Email:</strong> ${escapeHtml(email)}</div>
        <div><strong>Temporary Password:</strong> <code style="background:#ffffff;padding:2px 8px;border-radius:4px;border:1px solid #CBD5E1;font-size:14px;font-weight:700;color:#172B40;">${escapeHtml(temporaryPassword)}</code></div>
      </div>
      <p style="margin:20px 0;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#236B57;color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;">
          Sign In to Ashoka Group ATS
        </a>
      </p>
      <p style="font-size:12.5px;color:#64748B;">Direct link: ${formatLinkHtml(loginUrl)}</p>
      <p style="font-size:12.5px;color:#64748B;">For security, please change your temporary password after signing in (you can use "Forgot password?" on the login screen anytime).</p>
      <p style="margin-top:18px;">Warm regards,<br/><strong>Ashoka Group HR Team</strong></p>
    `,
  );
  return sendEmail({ to: email, subject, text, html });
}

export async function verifySmtpConnection() {
  const transporter = getTransporter();
  if (!transporter) {
    return { ok: false, error: 'SMTP is not configured.' };
  }
  try {
    await transporter.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
