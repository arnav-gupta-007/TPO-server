import { supabase, configured } from '../config/supabase.js';

export async function requireAuth(req, res, next) {
  if (!configured) return res.status(503).json({ error: { code: 'SERVICE_NOT_CONFIGURED', message: 'Authentication service is not configured.' } });
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue.' } });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: { code: 'INVALID_SESSION', message: 'Your session is invalid or expired.' } });
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id,full_name,role,permissions,active').eq('id', data.user.id).single();
  if (profileError || !profile?.active) return res.status(403).json({ error: { code: 'ACCESS_DENIED', message: 'Your account does not have portal access.' } });
  req.user = { id: data.user.id, email: data.user.email, ...profile };
  next();
}

export function requirePermission(permission) {
  return (req, res, next) => {
    if (req.user?.role === 'admin' || req.user?.permissions?.includes(permission)) return next();
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action.' } });
  };
}

export function requireAdmin(req, res, next) {
  if (req.user?.role === 'admin') return next();
  res.status(403).json({ error: { code: 'ADMIN_ONLY', message: 'Administrator access is required for this action.' } });
}
