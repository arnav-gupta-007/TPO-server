import { Router } from 'express';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission } from '../middleware/auth.js';

export const resources = Router();
const routes = { offers:'offers', 'campus-drives':'campus_drives' };
for (const [path,table] of Object.entries(routes)) resources.get(`/${path}`, requirePermission(`${path==='campus-drives'?'drives':path}:read`), async (req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const selection=table==='offers'?'*,organizations(name),students(full_name)':table==='campus_drives'?'*,organizations(name),drive_registrations(id)':'*';
  const {data,error}=await supabase.from(table).select(selection).order('created_at',{ascending:false}).limit(100);
  if(error)return next(Object.assign(new Error('Query failed'),{status:400,code:'QUERY_FAILED'}));
  res.json({data});
});
