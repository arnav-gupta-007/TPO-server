import { Router } from 'express';
import { z } from 'zod';
import { authClient, configured, supabase } from '../config/supabase.js';

export const settings=Router();
const unavailable=res=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Authentication service is not configured.'}});

settings.get('/',async(req,res,next)=>{
  try{
    const {data,error}=await supabase.from('profiles').select('id,full_name,role,permissions,active,created_at').eq('id',req.user.id).single();
    if(error)throw Object.assign(new Error('Could not load account settings.'),{status:400,code:'SETTINGS_QUERY_FAILED'});
    res.json({data:{...data,email:req.user.email||null}});
  }catch(error){next(error);}
});

settings.patch('/profile',async(req,res,next)=>{
  const body=z.object({full_name:z.string().trim().min(2).max(160)}).safeParse(req.body);
  if(!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:body.error.issues[0]?.message||'Enter a valid display name.'}});
  try{
    const {data,error}=await supabase.from('profiles').update({full_name:body.data.full_name}).eq('id',req.user.id).select('id,full_name,role,permissions,active').single();
    if(error)throw Object.assign(new Error('Could not update your profile.'),{status:400,code:'SETTINGS_UPDATE_FAILED'});
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'settings.profile.updated',entity_type:'profile',entity_id:req.user.id,metadata:{full_name:data.full_name}});
    res.json({data});
  }catch(error){next(error);}
});

settings.put('/password',async(req,res,next)=>{
  if(!configured||!authClient)return unavailable(res);
  const body=z.object({current_password:z.string().min(1).max(256),new_password:z.string().min(8,'New password must be at least 8 characters.').max(256)}).safeParse(req.body);
  if(!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:body.error.issues[0]?.message||'Enter valid password details.'}});
  if(!req.user.email)return res.status(400).json({error:{code:'PASSWORD_EMAIL_REQUIRED',message:'Add an email address to your account before changing its password.'}});
  if(body.data.current_password===body.data.new_password)return res.status(422).json({error:{code:'PASSWORD_UNCHANGED',message:'Choose a new password that differs from your current password.'}});
  try{
    const {data:verified,error:verifyError}=await authClient.auth.signInWithPassword({email:req.user.email,password:body.data.current_password});
    if(verifyError||verified.user?.id!==req.user.id)return res.status(400).json({error:{code:'CURRENT_PASSWORD_INVALID',message:'Current password is incorrect.'}});
    const {error:updateError}=await supabase.auth.admin.updateUserById(req.user.id,{password:body.data.new_password});
    if(updateError)throw Object.assign(new Error(updateError.message||'Could not change password.'),{status:400,code:'PASSWORD_UPDATE_FAILED'});
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'settings.password.updated',entity_type:'profile',entity_id:req.user.id,metadata:{}});
    res.json({data:{message:'Password updated successfully.'}});
  }catch(error){next(error);}
});
