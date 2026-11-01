import { Router } from 'express';
import { z } from 'zod';
import { authClient, configured, missingAuthConfig, missingDatabaseConfig, supabase } from '../config/supabase.js';

export const auth = Router();
const phoneSchema=z.object({phone:z.string().trim().regex(/^\+[1-9]\d{7,14}$/,'Enter a valid international phone number.')});
const verifySchema=phoneSchema.extend({token:z.string().trim().regex(/^\d{6,8}$/,'Enter the verification code.')});
const passwordSchema=z.object({email:z.email().trim().toLowerCase(),password:z.string().min(8,'Password must be at least 8 characters.').max(256,'Password is too long.')});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const transientAuthError=error=>error?.name==='AuthRetryableFetchError';
const SESSION_TTL_SECONDS=2*24*60*60;

async function issueStaffSession(user,session,res,sessionExpiresAt=Math.floor(Date.now()/1000)+SESSION_TTL_SECONDS){
  let profileResult;
  for(let attempt=0;attempt<2;attempt++){
    try{
      profileResult=await supabase.from('profiles').select('id,full_name,role,permissions,active').eq('id',user.id).single();
      if(!profileResult.error||profileResult.error.status<500||attempt===1)break;
    }catch(error){
      if(attempt===1)throw error;
    }
    await pause(250);
  }
  const {data:profile,error:profileError}=profileResult||{};
  if(profileError?.status>=500)return res.status(503).json({error:{code:'PROFILE_LOOKUP_TEMPORARILY_UNAVAILABLE',message:'Sign-in succeeded, but your staff profile could not be loaded. Please retry shortly.'}});
  if(profileError||!profile?.active)return res.status(403).json({error:{code:'ACCESS_DENIED',message:'This account does not have placement portal access.'}});
  return res.json({data:{accessToken:session.access_token,refreshToken:session.refresh_token,expiresAt:session.expires_at,sessionExpiresAt,user:{id:profile.id,name:profile.full_name,role:profile.role,permissions:profile.permissions}}});
}

auth.post('/refresh',async(req,res)=>{
  if(!authClient||!configured)return res.status(503).json({error:{code:'AUTH_NOT_CONFIGURED',message:'Authentication is not fully configured.'}});
  const refreshToken=z.string().trim().min(1).safeParse(req.body?.refreshToken);
  if(!refreshToken.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'A refresh token is required.'}});
  const sessionExpiresAt=z.number().int().positive().safeParse(Number(req.body?.sessionExpiresAt));
  if(!sessionExpiresAt.success||sessionExpiresAt.data<=Math.floor(Date.now()/1000))return res.status(401).json({error:{code:'INVALID_SESSION',message:'Your session has expired.'}});
  const {data,error}=await authClient.auth.refreshSession({refresh_token:refreshToken.data});
  if(error||!data.user||!data.session)return res.status(401).json({error:{code:'INVALID_SESSION',message:'Your session is invalid or expired.'}});
  return issueStaffSession(data.user,data.session,res,sessionExpiresAt.data);
});

auth.post('/otp',async(req,res)=>{
  if(!authClient)return res.status(503).json({error:{code:'AUTH_NOT_CONFIGURED',message:`Authentication is not configured. Add ${missingAuthConfig.join(' and ')} to server/.env and restart the API.`}});
  const parsed=phoneSchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:parsed.error.issues[0].message}});
  const {error}=await authClient.auth.signInWithOtp({phone:parsed.data.phone,options:{shouldCreateUser:false}});
  if(error)return res.status(400).json({error:{code:'OTP_REQUEST_FAILED',message:'Could not send a verification code. Check the number or contact your administrator.'}});
  res.json({data:{message:'If the number is registered, a verification code has been sent.'}});
});

auth.post('/verify',async(req,res)=>{
  if(!authClient||!configured){const missing=[...missingAuthConfig,...missingDatabaseConfig].filter((value,index,array)=>array.indexOf(value)===index);return res.status(503).json({error:{code:'AUTH_NOT_CONFIGURED',message:`Authentication is not fully configured. Add ${missing.join(' and ')} to server/.env and restart the API.`}});}
  const parsed=verifySchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:parsed.error.issues[0].message}});
  const {data,error}=await authClient.auth.verifyOtp({phone:parsed.data.phone,token:parsed.data.token,type:'sms'});
  if(error||!data.user)return res.status(401).json({error:{code:'INVALID_CODE',message:'The code is invalid or expired.'}});
  return issueStaffSession(data.user,data.session,res);
});

auth.post('/password',async(req,res)=>{
  if(!authClient||!configured){const missing=[...missingAuthConfig,...missingDatabaseConfig].filter((value,index,array)=>array.indexOf(value)===index);return res.status(503).json({error:{code:'AUTH_NOT_CONFIGURED',message:`Authentication is not fully configured. Add ${missing.join(' and ')} to server/.env and restart the API.`}});}
  const parsed=passwordSchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:parsed.error.issues[0].message}});
  let {data,error}=await authClient.auth.signInWithPassword({email:parsed.data.email,password:parsed.data.password});
  if(transientAuthError(error)){
    await pause(250);
    ({data,error}=await authClient.auth.signInWithPassword({email:parsed.data.email,password:parsed.data.password}));
  }
  if(transientAuthError(error))return res.status(503).json({error:{code:'AUTH_TEMPORARILY_UNAVAILABLE',message:'The sign-in service is temporarily unavailable. Please try again shortly.'}});
  if(error||!data.user||!data.session)return res.status(401).json({error:{code:'INVALID_CREDENTIALS',message:'Email or password is incorrect.'}});
  return issueStaffSession(data.user,data.session,res);
});

auth.post('/logout',async(req,res)=>{
  if(!configured)return res.status(503).json({error:{code:'AUTH_NOT_CONFIGURED',message:'Authentication is not configured.'}});
  const token=req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if(token)await supabase.auth.admin.signOut(token,'local');
  res.json({data:{message:'Signed out.'}});
});
