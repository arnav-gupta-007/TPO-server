import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const configDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(configDir, '../..');
dotenv.config({ path: resolve(serverRoot, '.env') });
dotenv.config({ path: resolve(serverRoot, '../.env') });

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_ANON_KEY;
export const configured = Boolean(url && serviceKey);
export const authConfigured = Boolean(url && anonKey);
export const missingAuthConfig = [!url && 'SUPABASE_URL', !anonKey && 'SUPABASE_ANON_KEY'].filter(Boolean);
export const missingDatabaseConfig = [!url && 'SUPABASE_URL', !serviceKey && 'SUPABASE_SERVICE_ROLE_KEY'].filter(Boolean);
export const supabase = configured ? createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
export const authClient = authConfigured ? createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
