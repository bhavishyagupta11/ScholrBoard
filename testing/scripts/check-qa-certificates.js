import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateIntegrationTestDatabaseUri } from '../../server/tests/helpers/testDatabaseGuard.js';

const local = process.argv.includes('--local');
const base = local ? process.env.E2E_API_URL : process.env.SCHOLR_QA_STAGING_API_URL;
const frontend = process.env.SCHOLR_QA_STAGING_FRONTEND_URL;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let session;
let email = process.env.SCHOLR_QA_STUDENT_EMAIL;
let password = process.env.SCHOLR_QA_STUDENT_PASSWORD;
async function request(label, path, options = {}) {
  const response = await fetch(base + path, { ...options, headers:{...options.headers,...(session && {Authorization:'Bearer '+session})},redirect:'error',signal:AbortSignal.timeout(120000) });
  const id=response.headers.get('rndr-id') || response.headers.get('x-request-id') || '';
  console.log(JSON.stringify({ check:label,status:response.status,time:new Date().toISOString(),requestId:/^[a-zA-Z0-9_-]{1,64}$/.test(id)?id:'' }));
  if (!response.ok) throw new Error(label + ' returned ' + response.status);
  return response;
}
async function post(label,path,body) {
  return (await request(label,path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
}
async function login() {
  session=null;
  const result=await post('student sign-in','/auth/login',{email,password,portalRole:'student'});
  if (!result.token || result.user?.role !== 'student' || String(result.user.email).toLowerCase() !== email.toLowerCase()) throw new Error('Designated student identity check failed');
  session=result.token;
}
async function main() {
  if (!local) {
    for (const [setting, value] of Object.entries({ SCHOLR_QA_STAGING_API_URL:base, SCHOLR_QA_STAGING_FRONTEND_URL:frontend, SCHOLR_QA_STUDENT_EMAIL:email, SCHOLR_QA_STUDENT_PASSWORD:password })) {
      if (!value?.trim()) throw new Error('Missing protected staging configuration: ' + setting);
    }
    const prod = new Set(['scholrboard.onrender.com','scholr-board-360.vercel.app']);
    for (const address of [base,frontend]) {
      let url;
      try { url=new URL(address); } catch { throw new Error('Invalid staging URL'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || prod.has(url.hostname.toLowerCase().replace(/\\.$/,''))) throw new Error('Dedicated HTTPS staging URLs required');
    }
    if (!base.endsWith('/api')) throw new Error('Staging API URL must end in /api');
    const response=await fetch(frontend,{redirect:'error',signal:AbortSignal.timeout(30000)});
    if (response.status!==200) throw new Error('Staging frontend unavailable');
    console.log(JSON.stringify({check:'staging frontend',status:response.status}));
  }
  if (local) {
    validateIntegrationTestDatabaseUri(process.env.MONGODB_URI_TEST);
    if (new URL(base).hostname !== '127.0.0.1') throw new Error('Local API must use loopback');
    const users=JSON.parse(await readFile(new URL('../.test-users.json',import.meta.url)));
    email=users.users.student.email; password=users.password;
  }
  if (!email || !password) throw new Error('QA runner requires SCHOLR_QA_STUDENT_EMAIL and SCHOLR_QA_STUDENT_PASSWORD');
  await login();
  const fixtures=[
    ['valid-pdf.pdf','application/pdf','a14b94de66d30907e8bb46e0d5062bcd0d579ffb9d12871508897855ddc35c57'],
    ['qa-workshop.png','image/png','a238245785df46069845676299dfe1b5f5f9b37cbb32bc956e021169f46ec17f'],
  ];
  for (const [name,mime,sha] of fixtures) {
    const bytes=await readFile(new URL('../fixtures/'+name,import.meta.url));
    if (digest(bytes)!==sha) throw new Error('Unexpected fixture digest');
    const {profile}=await (await request('read own profile','/profile/me')).json();
    // Only reuse a previous synthetic record after byte-for-byte verification.
    let fileUrl;
    for (const c of profile.certifications || []) {
      if (c.credentialId!=='QA-CERT-1129' || !c.sourceFileUrl) continue;
      const existing=await request('verify previous synthetic file','/upload/proxy?url='+encodeURIComponent(c.sourceFileUrl));
      if (digest(Buffer.from(await existing.arrayBuffer()))===sha) { fileUrl=c.sourceFileUrl;break; }
    }
    if (!fileUrl) {
      const form=new FormData();
      form.append('certificate',new Blob([bytes],{type:mime}),name);
      fileUrl=(await (await request(name+' upload','/upload/certificate',{method:'POST',body:form})).json()).fileUrl;
    }
    const extract=()=>post(name+' extract','/ai/extract-certificate',{fileUrl,mimeType:mime});
    const first=await extract();
    const sameMetadata = c => /data literacy/i.test(c?.title || '') && /example qa academy/i.test(c?.issuedBy || '') && /QA-CERT-1129/i.test(c?.credentialId || '');
    if (!sameMetadata(first.certificate)) throw new Error(name+' synthetic metadata mismatch');
    await login();
    const repeated=await extract();
    if (repeated.certificate?._id!==first.certificate?._id) throw new Error('Duplicate extraction record');
    const saved=(await (await request('verify saved metadata','/profile/me')).json()).profile.certifications.filter(c=>c.sourceFileUrl===fileUrl);
    if (saved.length!==1 || !sameMetadata(saved[0])) throw new Error('Persisted metadata mismatch');
    const source=await request('fresh-session download','/upload/proxy?url='+encodeURIComponent(fileUrl));
    if (digest(Buffer.from(await source.arrayBuffer()))!==sha) throw new Error('Downloaded digest mismatch');
    console.log(name+' metadata, identity, uniqueness and retrieval passed');
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
