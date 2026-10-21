import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { requireAuth } from './middleware/auth.js';
import { notFound, errorHandler } from './middleware/errors.js';
import { students } from './modules/students.js';
import { resources } from './modules/resources.js';
import { analytics } from './modules/analytics.js';
import { recruitment } from './modules/recruitment.js';
import { organizations } from './modules/organizations.js';
import { auth } from './modules/auth.js';
import { bulkImports } from './modules/bulk-imports.js';
import { organizationParticipation } from './modules/organization-participation.js';
import { team } from './modules/team.js';
import { settings } from './modules/settings.js';
import { courses } from './modules/courses.js';

const API_RATE_WINDOW_MS = Number(process.env.API_RATE_WINDOW_MS) || 60_000;
const API_RATE_LIMIT = 1_000_000_000;

const AUTH_RATE_WINDOW_MS = Number(process.env.AUTH_RATE_WINDOW_MS) || 15 * 60_000;
const AUTH_RATE_LIMIT = 1_000_000_000;

export const app=express();

app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(cors({
  origin: [
    'http://localhost:5173',
    'http://localhost:5174',
    process.env.CLIENT_ORIGIN
  ].filter(Boolean),
  credentials: false
}));

app.use(express.json({limit:'5mb'}));
app.use((req,res,next)=>{req.id=crypto.randomUUID();res.setHeader('X-Request-Id',req.id);next();});
app.get('/api/v1/health',(req,res)=>res.json({data:{status:'ok'}}));


app.use('/api/v1', rateLimit({
  windowMs: API_RATE_WINDOW_MS,
  limit: API_RATE_LIMIT,
  standardHeaders: true,
  legacyHeaders: false
}));

app.use('/api/v1/auth', rateLimit({
  windowMs: AUTH_RATE_WINDOW_MS,
  limit: AUTH_RATE_LIMIT,
  standardHeaders: true,
  legacyHeaders: false
}));


app.use('/api/v1/auth',auth);
app.use('/api/v1',requireAuth);
app.use('/api/v1/students',students);
app.use('/api/v1/recruitment',recruitment);
app.use('/api/v1/organizations',organizations);
app.use('/api/v1/organizations/participation',organizationParticipation);
app.use('/api/v1/team',team);
app.use('/api/v1/settings',settings);
app.use('/api/v1/courses',courses);
app.use('/api/v1/bulk-imports',bulkImports);
app.use('/api/v1',resources);
app.use('/api/v1/analytics',analytics);
app.use(notFound);
app.use(errorHandler);
