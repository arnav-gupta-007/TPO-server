import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission, requireAdmin } from '../middleware/auth.js';

export const organizations=Router();
const read=requirePermission('organizations:read'),write=requirePermission('organizations:write');
const schema=z.object({
  name:z.string().trim().min(1).max(180),purpose:z.string().trim().max(2000).nullable().optional(),
  contact_name:z.string().max(160).nullable().optional(),contact_phone:z.string().max(30).nullable().optional(),contact_email:z.union([z.email(),z.literal(''),z.null()]).optional(),
  placement_type:z.enum(['full_time_placement']).default('full_time_placement'),status:z.enum(['active','on_hold','closed']).default('active'),
  package_offered:z.number().min(0).nullable().optional(),package_unit:z.enum(['lpa','inr']).default('lpa'),package_details:z.string().max(1000).nullable().optional(),notes:z.string().max(3000).nullable().optional(),
  eligible_batches:z.array(z.number().int().min(1950).max(2100)).max(20).default([]),eligible_course_ids:z.array(z.uuid()).max(200).default([]),eligible_course_groups:z.array(z.enum(['PG','UG'])).max(2).default([]),eligible_specializations:z.array(z.string().trim().min(1).max(120)).max(100).default([]),scholar_numbers:z.array(z.string().trim().min(1).max(80)).max(2000).default([]),
});
const organizationImportSchema=z.object({
  name:z.string().trim().min(1).max(180),
  contact_name:z.string().max(160).optional(),contact_phone:z.string().max(30).optional(),contact_email:z.union([z.email(),z.literal(''),z.null()]).optional(),
  status:z.enum(['active','on_hold','closed']).default('active'),notes:z.string().max(3000).optional(),
});
const fail=(message,code='QUERY_FAILED')=>Object.assign(new Error(message),{status:400,code});
const unavailable=(res)=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
const selection='id,serial_no,name,purpose,contact_name,contact_phone,contact_email,placement_type,status,highest_package_lpa,package_details,notes,created_at,organization_eligible_batches(batch),organization_eligible_courses(course_id,course_group,courses(name)),organization_eligible_specializations(specialization),organization_student_lists(students(scholar_number,courses(level)))';
function shape(row, offerRows=[], driveRows=[]){
  const studentRows=(row.organization_student_lists||[]).map(item=>item.students).filter(Boolean);
  const uniqueStudents=new Map();
  for(const offer of offerRows){const item=uniqueStudents.get(offer.student_id)||{joined:false,level:offer.students?.courses?.level};item.joined||=offer.status==='accepted';uniqueStudents.set(offer.student_id,item);}
  const packageValues=[row.highest_package_lpa,...offerRows.map(offer=>offer.ctc_lpa),...driveRows.map(drive=>drive.package_lpa)].map(value=>value==null?NaN:Number(value)).filter(Number.isFinite);
  return {...row,eligibleBatches:(row.organization_eligible_batches||[]).map(item=>item.batch).sort((a,b)=>a-b),eligibleCourses:(row.organization_eligible_courses||[]).map(item=>item.course_group?`${item.course_group} (all)`:item.courses?.name).filter(Boolean),eligibleCourseIds:(row.organization_eligible_courses||[]).map(item=>item.course_id).filter(Boolean),eligibleCourseGroups:(row.organization_eligible_courses||[]).map(item=>item.course_group).filter(Boolean),eligibleSpecializations:(row.organization_eligible_specializations||[]).map(item=>item.specialization),scholarNumbers:studentRows.map(item=>item.scholar_number),studentCount:studentRows.length,tally:{PG:studentRows.filter(item=>item.courses?.level==='PG').length,UG:studentRows.filter(item=>item.courses?.level==='UG').length},passedStudentCount:uniqueStudents.size,joinedStudentCount:[...uniqueStudents.values()].filter(item=>item.joined).length,highestOfferCtc:packageValues.length?Math.max(...packageValues):null};
}
async function resolveStudents(numbers){
  if(!numbers.length)return {ids:[],unknown:[]};
  const unique=[...new Set(numbers.map(value=>value.trim()).filter(Boolean))];
  const found=new Map();
  for(let start=0;start<unique.length;start+=500){const {data,error}=await supabase.from('students').select('id,scholar_number').is('archived_at',null).in('scholar_number',unique.slice(start,start+500));if(error)throw fail('Could not match scholar numbers to students.');for(const row of data||[])found.set(row.scholar_number,row.id);}
  return {ids:[...found.values()],unknown:unique.filter(value=>!found.has(value))};
}
async function loadCourses(){
  let result=await supabase.from('courses').select('id,name,code,school,level,specializations').eq('active',true).order('level').order('name');
  if(result.error&&(result.error.code==='42703'||result.error.code==='PGRST204'||/specializations.*(does not exist|schema cache)|column.*specializations/i.test(result.error.message||''))){
    result=await supabase.from('courses').select('id,name,code,school,level').eq('active',true).order('level').order('name');
    result.data=(result.data||[]).map(course=>({...course,specializations:[]}));
  }
  return result;
}
async function loadOrganizationOffers(organizationId){
  const rows=[];
  for(let from=0;;from+=1000){
    let query=supabase.from('offers').select('id,organization_id,student_id,status,ctc_lpa,students(courses(level))').order('id').range(from,from+999);
    if(organizationId)query=query.eq('organization_id',organizationId);
    const {data,error}=await query;
    if(error)return {data:null,error};
    rows.push(...(data||[]));
    if(!data||data.length<1000)break;
  }
  return {data:rows,error:null};
}
async function loadOrganizationDrives(organizationId){
  const rows=[];
  for(let from=0;;from+=1000){let query=supabase.from('campus_drives').select('organization_id,package_lpa').order('id').range(from,from+999);if(organizationId)query=query.eq('organization_id',organizationId);const {data,error}=await query;if(error)return {data:null,error};rows.push(...(data||[]));if(!data||data.length<1000)break;}
  return {data:rows,error:null};
}

organizations.get('/options',write,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const [coursesResult,studentsResult]=await Promise.all([
    loadCourses(),
    (async()=>{const rows=[];for(let from=0;;from+=1000){const {data,error}=await supabase.from('students').select('full_name,scholar_number,batch,specialization,courses(name,level)').is('archived_at',null).order('scholar_number').range(from,from+999);if(error)return {error};rows.push(...(data||[]));if(!data||data.length<1000)break;}return {data:rows};})(),
  ]);
  if(coursesResult.error||studentsResult.error)return next(fail('Could not load organization form options.'));
  const students=studentsResult.data||[];
  const courseSpecializations=(coursesResult.data||[]).flatMap(course=>course.specializations||[]);
  res.json({data:{courses:coursesResult.data||[],students,specializations:[...new Set([...courseSpecializations,...students.map(row=>row.specialization?.trim()).filter(Boolean)])].sort((a,b)=>a.localeCompare(b))}});
});

organizations.get('/',read,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const [{data,error},offerResult,driveResult]=await Promise.all([
    supabase.from('organizations').select(selection).is('archived_at',null).order('name').limit(1000),
    loadOrganizationOffers(),
    loadOrganizationDrives(),
  ]);
  if(error)return next(fail('Could not load organizations.'));
  if(offerResult.error)return next(fail('Could not load organization offer summaries.'));
  if(driveResult.error)return next(fail('Could not load organization drive packages.'));
  const offersByOrg=new Map();for(const offer of offerResult.data||[]){const rows=offersByOrg.get(offer.organization_id)||[];rows.push(offer);offersByOrg.set(offer.organization_id,rows);}
  const drivesByOrg=new Map();for(const drive of driveResult.data||[]){const rows=drivesByOrg.get(drive.organization_id)||[];rows.push(drive);drivesByOrg.set(drive.organization_id,rows);}
  res.json({data:(data||[]).map(row=>shape(row,offersByOrg.get(row.id)||[],drivesByOrg.get(row.id)||[]))});
});

organizations.get('/:id',read,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success)return res.status(400).json({error:{code:'INVALID_ID',message:'Organization ID is invalid.'}});
  const [{data,error},offerResult,driveResult]=await Promise.all([
    supabase.from('organizations').select(selection).eq('id',id.data).is('archived_at',null).maybeSingle(),
    loadOrganizationOffers(id.data),
    loadOrganizationDrives(id.data),
  ]);
  if(error)return next(fail('Could not load organization details.'));
  if(offerResult.error)return next(fail('Could not load organization offer summaries.'));
  if(driveResult.error)return next(fail('Could not load organization drive packages.'));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Organization not found.'}});
  res.json({data:shape(data,offerResult.data||[],driveResult.data||[])});
});

async function save(req,res,next,id=null){
  if(!configured)return unavailable(res);
  const parsed=schema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the organization details.',details:parsed.error.issues.map(issue=>({field:issue.path.join('.'),message:issue.message}))}});
  try{
    const body=parsed.data;
    const {ids,unknown}=await resolveStudents(body.scholar_numbers);
    if(unknown.length)return res.status(422).json({error:{code:'UNKNOWN_SCHOLAR_NUMBERS',message:`These scholar numbers were not found: ${unknown.slice(0,20).join(', ')}${unknown.length>20?'…':''}`,unknown}});
    const highest=body.package_offered==null?null:body.package_unit==='inr'?body.package_offered/100000:body.package_offered;
    const organization={name:body.name,purpose:body.purpose||null,contact_name:body.contact_name||null,contact_phone:body.contact_phone||null,contact_email:body.contact_email||null,placement_type:body.placement_type,status:body.status,highest_package_lpa:highest,package_details:body.package_details||null,notes:body.notes||null};
    const {data,error}=await supabase.rpc('save_organization_record',{p_organization:organization,p_organization_id:id,p_batches:body.eligible_batches,p_course_ids:body.eligible_course_ids,p_course_groups:body.eligible_course_groups,p_specializations:body.eligible_specializations,p_student_ids:ids});
    if(error){
      if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_ORGANIZATION',message:'An organization with that name already exists.'}});
      if(error.code==='23503')return res.status(422).json({error:{code:'INVALID_REFERENCE',message:'One or more course or student references are invalid.'}});
      if(error.message?.includes('Organization record not found'))return res.status(404).json({error:{code:'NOT_FOUND',message:'Organization not found.'}});
      return next(Object.assign(new Error(error.message||'Could not save organization.'),{status:400,code:'SAVE_FAILED'}));
    }
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:id?'organization.updated':'organization.created',entity_type:'organization',entity_id:data.id,metadata:{students:ids.length}});
    res.status(id?200:201).json({data:{...data,eligibleBatches:body.eligible_batches,eligibleCourseIds:body.eligible_course_ids,eligibleCourseGroups:body.eligible_course_groups,eligibleSpecializations:body.eligible_specializations,scholarNumbers:body.scholar_numbers,studentCount:ids.length}});
  }catch(error){next(error);}
}
organizations.post('/',write,(req,res,next)=>save(req,res,next));
organizations.patch('/:id',write,(req,res,next)=>{const id=z.uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:{code:'INVALID_ID',message:'Organization ID is invalid.'}});return save(req,res,next,id.data);});

organizations.delete('/:id',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Organization ID is invalid.'}});
  const {data,error}=await supabase.rpc('delete_organization_cascade',{p_organization_id:id.data,p_actor_id:req.user.id});
  if(error){
    if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'ORGANIZATION_DELETE_MIGRATION_REQUIRED',message:'Apply migration 018_organization_delete.sql before deleting organizations.'}});
    if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Organization not found.'}});
    return next(Object.assign(new Error('Could not delete the organization and its linked recruitment records.'),{status:400,code:'ORGANIZATION_DELETE_FAILED'}));
  }
  let fileCleanupWarning=false;
  if(data?.jd_file_paths?.length){
    const {error:storageError}=await supabase.storage.from('campus-drive-documents').remove(data.jd_file_paths);
    fileCleanupWarning=Boolean(storageError);
  }
  res.json({data:{id:data.id,name:data.name,deleted_drives:data.deleted_drives||0,deleted_offers:data.deleted_offers||0,file_cleanup_warning:fileCleanupWarning}});
});

organizations.post('/import',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const parsed=z.object({rows:z.array(organizationImportSchema).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Import must contain 1 to 500 valid organization rows.',details:parsed.error.issues.slice(0,30).map(issue=>({row:Number(issue.path[1])+2,field:issue.path.slice(2).join('.'),message:issue.message}))}});
  const names=new Set();
  for(const row of parsed.data.rows){const key=row.name.trim().toLowerCase();if(names.has(key))return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`The file contains a duplicate organization name: ${row.name}.`}});names.add(key);}
  let imported=0;const failures=[];
  for(let index=0;index<parsed.data.rows.length;index++){
    const body=schema.parse(parsed.data.rows[index]);
    try{
      const {ids,unknown}=await resolveStudents(body.scholar_numbers);
      if(unknown.length){failures.push({row:index+2,message:`Unknown scholar numbers: ${unknown.slice(0,10).join(', ')}`});continue;}
      const highest=body.package_offered==null?null:body.package_unit==='inr'?body.package_offered/100000:body.package_offered;
      const organization={name:body.name,purpose:body.purpose||null,contact_name:body.contact_name||null,contact_phone:body.contact_phone||null,contact_email:body.contact_email||null,placement_type:body.placement_type,status:body.status,highest_package_lpa:highest,package_details:body.package_details||null,notes:body.notes||null};
      const {data,error}=await supabase.rpc('save_organization_record',{p_organization:organization,p_organization_id:null,p_batches:body.eligible_batches,p_course_ids:body.eligible_course_ids,p_course_groups:body.eligible_course_groups,p_specializations:body.eligible_specializations,p_student_ids:ids});
      if(error){failures.push({row:index+2,message:error.code==='23505'?'Organization already exists.':error.code==='23503'?'Invalid course or student reference.':'Could not save organization.'});continue;}
      imported++;await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'organization.imported',entity_type:'organization',entity_id:data.id,metadata:{students:ids.length}});
    }catch{failures.push({row:index+2,message:'Could not process organization row.'});}
  }
  res.status(failures.length?207:201).json({data:{imported,failed:failures.length,errors:failures.slice(0,50)}});
});
