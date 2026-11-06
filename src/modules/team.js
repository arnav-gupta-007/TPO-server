import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requireAdmin } from '../middleware/auth.js';

export const team=Router();
const permissionCatalog=['students:read','students:write','organizations:read','organizations:write','offers:read','offers:write','drives:read','drives:write','recruitment:read','recruitment:write','recruitment:attendance','analytics:read','settings:read'];
const roles=['admin','staff','viewer'];
const permissionsForRole=(role,permissions)=>[...new Set(role==='admin'?[]:role==='viewer'?permissions.filter(permission=>permission.endsWith(':read')):permissions.includes('recruitment:attendance')?[...permissions,'recruitment:read']:permissions)];
const unavailable=res=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});

team.get('/',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  try{
    const profiles=[];
    for(let from=0;;from+=1000){const {data,error}=await supabase.from('profiles').select('id,full_name,role,permissions,active,created_at').order('full_name').range(from,from+999);if(error)throw Object.assign(new Error('Could not load staff profiles.'),{status:400,code:'TEAM_QUERY_FAILED'});profiles.push(...(data||[]));if(!data||data.length<1000)break;}
    const authById=new Map();
    for(let from=0;from<profiles.length;from+=20){
      const batch=await Promise.all(profiles.slice(from,from+20).map(async profile=>{
        const {data,error}=await supabase.auth.admin.getUserById(profile.id);
        return error?null:[profile.id,data.user];
      }));
      for(const entry of batch)if(entry)authById.set(entry[0],entry[1]);
    }
    const users=profiles.map(profile=>{const authUser=authById.get(profile.id);return {...profile,email:authUser?.email||null,phone:authUser?.phone||null,permissions:(profile.permissions||[]).filter(permission=>permissionCatalog.includes(permission))};});
    res.json({data:{users,permissionCatalog}});
  }catch(error){next(error);}
});

team.post('/',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const body=z.object({full_name:z.string().trim().min(2).max(160),email:z.email().trim().toLowerCase(),password:z.string().min(8).max(256),role:z.enum(roles),permissions:z.array(z.enum(permissionCatalog)).max(permissionCatalog.length).default([])}).safeParse(req.body);
  if(!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:body.error.issues[0]?.message||'Enter valid staff details.'}});
  const permissions=permissionsForRole(body.data.role,body.data.permissions);
  try{
    const {data:created,error:createError}=await supabase.auth.admin.createUser({email:body.data.email,password:body.data.password,email_confirm:true,user_metadata:{full_name:body.data.full_name}});
    if(createError){const conflict=/already|registered|exists/i.test(createError.message||'');return res.status(conflict?409:400).json({error:{code:conflict?'EMAIL_ALREADY_EXISTS':'TEAM_CREATE_FAILED',message:conflict?'An account with this email already exists.':createError.message||'Could not create this account.'}});}
    const {data:profile,error:profileError}=await supabase.from('profiles').insert({id:created.user.id,full_name:body.data.full_name,role:body.data.role,permissions,active:true}).select('id,full_name,role,permissions,active,created_at').single();
    if(profileError){await supabase.auth.admin.deleteUser(created.user.id);throw Object.assign(new Error('The account was created but its staff profile could not be saved.'),{status:400,code:'TEAM_PROFILE_CREATE_FAILED'});}
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'team.account.created',entity_type:'profile',entity_id:profile.id,metadata:{email:created.user.email,role:profile.role,permissions}});
    res.status(201).json({data:{...profile,email:created.user.email,phone:created.user.phone||null}});
  }catch(error){next(error);}
});

team.put('/:profileId/access',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const id=z.uuid().safeParse(req.params.profileId),body=z.object({role:z.enum(roles),permissions:z.array(z.enum(permissionCatalog)).max(permissionCatalog.length)}).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a valid role and permissions.'}});
  if(id.data===req.user.id)return res.status(403).json({error:{code:'SELF_ACCESS_CHANGE',message:'You cannot change your own role or permissions here.'}});
  const permissions=permissionsForRole(body.data.role,body.data.permissions);
  const {data,error}=await supabase.from('profiles').update({role:body.data.role,permissions}).eq('id',id.data).select('id,full_name,role,permissions,active,created_at').maybeSingle();
  if(error)return next(Object.assign(new Error('Could not update staff access.'),{status:400,code:'TEAM_UPDATE_FAILED'}));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Staff profile was not found.'}});
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'team.access.updated',entity_type:'profile',entity_id:id.data,metadata:{role:data.role,permissions}});
  const {data:authData}=await supabase.auth.admin.getUserById(data.id);
  res.json({data:{...data,email:authData?.user?.email||null,phone:authData?.user?.phone||null}});
});
