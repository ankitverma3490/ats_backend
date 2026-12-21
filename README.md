# Ashoka Group ATS — Backend API

Production-ready REST API powering the **Ashoka Group Applicant Tracking System (ATS)** and **Master App** across Internal and External Franchise / Client recruitment workspaces.

## Tech Stack
- **Runtime**: Node.js (ESM, `>= 20`)
- **Framework**: Express 4
- **Database**: PostgreSQL with Prisma ORM
- **Authentication**: JWT (`jsonwebtoken`) + Password Hashing (`bcryptjs`)
- **File Storage**: Cloudinary + Multer memory streaming
- **Security & Observability**: Helmet, CORS, Morgan

---

## Project Structure
```text
├── prisma/
│   ├── schema.prisma          # PostgreSQL data models (20 tables)
│   └── seed.js                # Idempotent Ashoka Group demo data seed
├── src/
│   ├── index.js               # Server bootstrap & graceful shutdown
│   ├── app.js                 # Express app, CORS, security & route mounting
│   ├── config/
│   │   ├── prisma.js          # Singleton Prisma client
│   │   └── cloudinary.js      # Cloudinary SDK & Multer memory upload helper
│   ├── middleware/
│   │   ├── auth.js            # JWT verification & Super Admin guard
│   │   └── errorHandler.js    # Async wrapper, 404 & Prisma error handler
│   ├── routes/
│   │   ├── auth.routes.js     # Login, session, invitations, password reset
│   │   ├── workspaces.routes.js
│   │   ├── master.routes.js   # Projects, software modules, employees, activities
│   │   ├── ats.routes.js      # Requisitions, jobs, candidates, pipeline, offers, onboarding
│   │   └── uploads.routes.js  # Cloudinary file upload endpoint
│   └── utils/
│       └── helpers.js         # Stage mappers, role defaults & formatting helpers
├── .env.example
├── .editorconfig
├── .gitignore
└── package.json
```

---

## Environment Variables

Copy `.env.example` to `.env` and configure the following values:

| Variable | Required | Description |
| :--- | :---: | :--- |
| `PORT` | No | API server port (default: `5000`) |
| `NODE_ENV` | No | `development` or `production` |
| `CLIENT_URL` | Yes | Comma-separated allowed frontend origins (e.g. `http://localhost:5173,https://your-app.netlify.app`) |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_SECRET` | Yes | Secret key used to sign JWT tokens |
| `JWT_EXPIRES_IN` | No | Token lifetime (default: `7d`) |
| `CLOUDINARY_CLOUD_NAME` | Yes | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Yes | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Yes | Cloudinary API secret |
| `CLOUDINARY_FOLDER` | No | Base folder in Cloudinary (default: `ashoka-ats`) |

---

## Quick Start

```bash
# 1. Install dependencies (auto-generates Prisma Client)
npm install

# 2. Configure environment
cp .env.example .env

# 3. Push schema & seed initial Ashoka Group data
npm run db:setup

# 4. Run in development mode (auto-reloads on file changes)
npm run dev
```

### Seeded Accounts (Default Password: `Ashoka@123`)
- **Super Admin**: `vikram.joshi@ashokagroup.com`
- **HR Manager**: `rahul.sharma@ashokagroup.com`

---

## API Endpoints Overview

| Prefix | Purpose |
| :--- | :--- |
| `GET /api/health` | Service & PostgreSQL connectivity health check |
| `/api/auth/*` | Login, `/me`, demo accounts, invitation acceptance, forgot/reset password |
| `/api/workspaces` | List Ashoka Group recruitment workspaces |
| `/api/master/*` | Master App bootstrap, Projects CRUD, Software Modules, Employees & Permissions |
| `/api/ats/*` | ATS bootstrap, Requisitions, Jobs, Candidates, Applications, Assessments, Interviews, Selections, Offers, Onboarding, Notifications, Brands & Settings |
| `/api/uploads` | Authenticated multipart upload (`file` + `folder`) to Cloudinary |

---

## Deployment (Railway / Render)
1. Push this repository to GitHub/GitLab.
2. Create a new Web Service pointing to this repo.
3. Set **Build Command**: `npm install` (runs `prisma generate` automatically via `postinstall`) and **Start Command**: `npm start`.
4. Add all environment variables from `.env.example`, setting `CLIENT_URL` to your deployed frontend URL.
5. In your frontend repository, set `VITE_API_URL=https://<your-backend-domain>/api`.
# ats_backend
