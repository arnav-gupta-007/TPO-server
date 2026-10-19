import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission } from '../middleware/auth.js';

export const organizationParticipation=Router();
const read=requirePermission('organizations:read'),write=requirePermission('organizations:write');
const ready=res=>configured?null:res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
async function fetchAll(table,selection,configure=q=>q){const rows=[];for(let from=0;;from+=1000){const {data,error}=await configure(supabase.from(table).select(selection)).range(from,from+999);if(error)throw Object.assign(new Error('Participation data could not be loaded.'),{status:400,code:'QUERY_FAILED'});rows.push(...(data||[]));if(!data||data.length<1000)return rows;}}
const keyOf=(org,batch)=>`${org}:${batch}`;

organizationParticipation.get('/summary',read,async(req,res,next)=>{
  if(ready(res))return;
  try{
    const [organizations,drives,registrations,offers,processes,courses]=await Promise.all([
      fetchAll('organizations','id,name,placement_type,status',q=>q.is('archived_at',null)),
      fetchAll('campus_drives','id,organization_id,title,status'),
      fetchAll('drive_registrations','id,drive_id,student_id,registration_status,attendance_status,selection_status,students(id,full_name,scholar_number,batch,course_id,courses(name,level)),campus_drives(id,organization_id,title,status)'),
      fetchAll('offers','id,organization_id,student_id,joining_status,students(batch)'),
      fetchAll('recruitment_processes','id,organization_id,status'),
      fetchAll('courses','id,name,level,school',q=>q.eq('active',true)),
    ]);
    const search=String(req.query.search||'').trim().toLocaleLowerCase(),batch=String(req.query.batch||'');
    const orgById=new Map(organizations.map(org=>[org.id,org])),driveById=new Map(drives.map(drive=>[drive.id,drive])),courseById=new Map(courses.map(course=>[course.id,course]));
    const rowsByKey=new Map();
    function getRow(orgId,batchNo){const key=keyOf(orgId,batchNo);let row=rowsByKey.get(key);if(!row){const org=orgById.get(orgId);row={organizationId:orgId,organization:org?.name||'Unknown',batch:batchNo,registrationPG:0,registrationUG:0,registrationTotal:0,appearedPG:0,appearedUG:0,appearedTotal:0,notAppeared:0,selectedPG:0,selectedUG:0,selectedTotal:0,joined:0,source:new Set(),_students:new Map()};rowsByKey.set(key,row);}return row;}
    for(const registration of registrations){
      const drive=registration.campus_drives||driveById.get(registration.drive_id),student=registration.students;
      if(!drive||!student||registration.registration_status!=='registered')continue;
      const org=orgById.get(drive.organization_id);if(!org||!(!search||org.name.toLocaleLowerCase().includes(search))||batch&&String(student.batch)!==batch)continue;
      const course=courseById.get(student.course_id)||student.courses||{};
      const row=getRow(org.id,student.batch),studentRow=row._students.get(student.id)||{registered:false,appeared:false,selected:false,joined:false,level:course.level||'Other'};
      studentRow.registered=true;studentRow.appeared||=['present','selected'].includes(registration.attendance_status)||registration.selection_status==='selected';studentRow.selected||=registration.selection_status==='selected';studentRow.level=course.level;
      row._students.set(student.id,studentRow);row.source.add('Campus drives');
    }
    const organizationsWithRows=new Set([...rowsByKey.values()].map(row=>row.organizationId));for(const org of organizations){if(search&&!org.name.toLocaleLowerCase().includes(search))continue;if(!organizationsWithRows.has(org.id))getRow(org.id,batch||'—');}
    const joined=new Set();for(const offer of offers){if(offer.joining_status!=='joined'||!offer.students?.batch||batch&&String(offer.students.batch)!==batch)continue;joined.add(keyOf(offer.organization_id,`${offer.students.batch}:${offer.student_id}`));}
    for(const row of rowsByKey.values()){
      for(const [studentId,student] of row._students){const level=['PG','UG'].includes(student.level)?student.level:null;row.registrationTotal++;if(level)row[`registration${level}`]++;if(student.appeared){row.appearedTotal++;if(level)row[`appeared${level}`]++;}else row.notAppeared++;if(student.selected){row.selectedTotal++;if(level)row[`selected${level}`]++;}if(joined.has(keyOf(row.organizationId,`${row.batch}:${studentId}`))){student.joined=true;row.joined++;}}
    }
    const processStatusByOrganization=new Map();for(const process of processes){const values=processStatusByOrganization.get(process.organization_id)||[];values.push(process.status);processStatusByOrganization.set(process.organization_id,values);}
    const rows=[...rowsByKey.values()].map(row=>{const orgProcesses=processStatusByOrganization.get(row.organizationId)||[];const displayProcessStatus=orgProcesses.includes('active')?'Active':orgProcesses.includes('planning')?'Planning':orgProcesses.includes('completed')?'Completed':orgProcesses.includes('cancelled')?'Cancelled':orgById.get(row.organizationId)?.status||'—';return {...row,source:[...row.source].join(', ')||'—',processStatus:displayProcessStatus};}).sort((a,b)=>a.organization.localeCompare(b.organization)||Number(b.batch)-Number(a.batch));
    const sumKeys=['registrationPG','registrationUG','registrationTotal','appearedPG','appearedUG','appearedTotal','notAppeared','selectedPG','selectedUG','selectedTotal','joined'];
    const total=Object.fromEntries(sumKeys.map(key=>[key,rows.reduce((sum,row)=>sum+row[key],0)]));
    const allRegs=registrations.filter(row=>row.registration_status==='registered'&&row.students&&(!batch||String(row.students.batch)===batch));
    const regPeople=new Map();for(const row of allRegs){const org=row.campus_drives?.organization_id||driveById.get(row.drive_id)?.organization_id;if(!org)continue;const course=courseById.get(row.students.course_id)||row.students.courses||{},key=`${org}:${row.students.id}`,person=regPeople.get(key)||{level:course.level||'Other',appeared:false,selected:false};person.appeared||=['present','selected'].includes(row.attendance_status)||row.selection_status==='selected';person.selected||=row.selection_status==='selected';regPeople.set(key,person);}
    const people=[...regPeople.values()],pg=people.filter(person=>person.level==='PG').length,ug=people.filter(person=>person.level==='UG').length,joinedPeople=new Set(offers.filter(offer=>offer.joining_status==='joined'&&offer.students&&(!batch||String(offer.students.batch)===batch)).map(offer=>`${offer.organization_id}:${offer.student_id}`));
    const resultCards={fullTimeOrganizations:organizations.filter(org=>org.placement_type==='full_time_placement').length,registrationsPG:pg,registrationsUG:ug,registrationsTotal:people.length,appeared:people.filter(person=>person.appeared).length,notAppeared:people.filter(person=>!person.appeared).length,selected:people.filter(person=>person.selected).length,joined:joinedPeople.size};
    res.json({data:{rows,total,totalRows:rows.length,summary:resultCards,batches:[...new Set(registrations.map(row=>row.students?.batch).filter(Boolean))].sort((a,b)=>b-a)}});
  }catch(error){next(error);}
});

organizationParticipation.get('/attendance',read,async(req,res,next)=>{
  if(ready(res))return;
  const driveId=z.uuid().safeParse(req.query.driveId);if(!driveId.success)return res.status(422).json({error:{code:'DRIVE_REQUIRED',message:'Select a campus drive.'}});
  try{
    const search=String(req.query.search||'').trim().toLocaleLowerCase(),status=String(req.query.status||'');
    let query=supabase.from('drive_registrations').select('id,drive_id,student_id,registration_status,attendance_status,selection_status,registered_at,students(id,full_name,scholar_number,batch,placement_status,courses(name,level))').eq('drive_id',driveId.data).eq('registration_status','registered');
    if(status==='selected')query=query.eq('selection_status','selected');else if(['present','absent','excused'].includes(status))query=query.eq('attendance_status',status);else if(status==='not_marked')query=query.is('attendance_status',null);
    const {data,error}=await query.order('registered_at').limit(2000);if(error)throw Object.assign(new Error('Attendance records could not be loaded.'),{status:400,code:'QUERY_FAILED'});
    const rows=(data||[]).filter(row=>{const student=row.students;return student&&(!search||`${student.scholar_number} ${student.full_name}`.toLocaleLowerCase().includes(search));}).map(row=>({...row,displayStatus:row.selection_status==='selected'?'selected':row.attendance_status||'not_marked'}));
    res.json({data:{items:rows,total:rows.length,driveId:driveId.data}});
  }catch(error){next(error);}
});

organizationParticipation.patch('/attendance/:registrationId',write,async(req,res,next)=>{
  if(ready(res))return;
  const id=z.uuid().safeParse(req.params.registrationId),body=z.object({attendance_status:z.enum(['present','absent','excused']).nullable().optional(),selection_status:z.enum(['selected','not_selected']).optional()}).refine(value=>Object.keys(value).length>0).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a valid attendance or selection status.'}});
  const {data,error}=await supabase.from('drive_registrations').update(body.data).eq('id',id.data).select('id,attendance_status,selection_status').maybeSingle();
  if(error)return next(Object.assign(new Error('Could not update attendance.'),{status:400,code:'UPDATE_FAILED'}));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Attendance record not found.'}});
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'drive.attendance.updated',entity_type:'drive_registration',entity_id:id.data,metadata:body.data});res.json({data});
});

organizationParticipation.get('/students',read,async(req,res,next)=>{
  if(ready(res))return;
  try{
    const [students,registrations,courses]=await Promise.all([
      fetchAll('students','id,full_name,scholar_number,batch,placement_status,course_id,courses(id,name,level)',q=>q.is('archived_at',null)),
      fetchAll('drive_registrations','id,student_id,drive_id,registration_status,attendance_status,selection_status,campus_drives(id,title,organization_id,organizations(name))'),
      fetchAll('courses','id,name,level,school',q=>q.eq('active',true)),
    ]);
    const byStudent=new Map();for(const reg of registrations){if(reg.registration_status!=='registered')continue;const item=byStudent.get(reg.student_id)||{registered:0,appeared:0,absent:0,selected:0,details:[]};item.registered++;if(['present','selected'].includes(reg.attendance_status)||reg.selection_status==='selected')item.appeared++;if(reg.attendance_status==='absent')item.absent++;if(reg.selection_status==='selected')item.selected++;item.details.push({drive:reg.campus_drives?.title||'Campus drive',organization:reg.campus_drives?.organizations?.name||'—',status:reg.selection_status==='selected'?'selected':reg.attendance_status||'not marked'});byStudent.set(reg.student_id,item);}
    const search=String(req.query.search||'').trim().toLocaleLowerCase(),courseId=String(req.query.courseId||''),level=String(req.query.level||''),status=String(req.query.status||'');
    const courseById=new Map(courses.map(course=>[course.id,course]));
    let rows=students.filter(student=>{const course=courseById.get(student.course_id)||student.courses||{};return (!search||`${student.scholar_number} ${student.full_name}`.toLocaleLowerCase().includes(search))&&(!courseId||student.course_id===courseId)&&(!level||course.level===level)&&(!status||student.placement_status===status);}).map(student=>{const course=courseById.get(student.course_id)||student.courses||{};return {id:student.id,scholarNumber:student.scholar_number,name:student.full_name,batch:student.batch,course:course.name||'—',courseId:student.course_id,level:course.level||'—',status:student.placement_status||'unplaced',...(byStudent.get(student.id)||{registered:0,appeared:0,absent:0,selected:0,details:[]})};});
    rows.sort((a,b)=>String(a.scholarNumber).localeCompare(String(b.scholarNumber),undefined,{numeric:true}));
    const totalStudents=students.length,filteredCount=rows.length,page=Math.max(1,Number(req.query.page)||1),pageSize=Math.min(100,Math.max(10,Number(req.query.pageSize)||25)),pages=Math.max(1,Math.ceil(filteredCount/pageSize));
    res.json({data:{items:rows.slice((page-1)*pageSize,page*pageSize),totalStudents,filteredCount,page,pageSize,pages,courses,levels:['UG','PG'],statuses:[...new Set(students.map(student=>student.placement_status).filter(Boolean))].sort()}});
  }catch(error){next(error);}
});
