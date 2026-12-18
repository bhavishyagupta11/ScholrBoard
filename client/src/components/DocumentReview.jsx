import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/index.js';
import { useAuth } from '../contexts/AuthContext.jsx';
export default function DocumentReview({ userId }) {
  const { user } = useAuth();
  const [records,setRecords] = useState({ documents: [], jobs: [] });
  const [reason,setReason] = useState(''), [message,setMessage] = useState('');
  const refresh = useCallback(async () => setRecords(await apiRequest('/documents/owners/' + userId)), [userId]);
  useEffect(() => { if (user?.role === 'admin' && userId) refresh().catch(e => setMessage(e.message)); }, [userId,user?.role,refresh]);
  if (user?.role !== 'admin') return null;
  async function remove(doc) {
    if (!window.confirm('Remove this document and request storage erasure?')) return;
    try {
      const result = await apiRequest('/documents/' + doc.kind + '/' + doc.id, { method: 'DELETE', body: JSON.stringify({ reason }) });
      setMessage(result.detail); await refresh();
    } catch (e) { setMessage(e.message); }
  }
  return <section className="card p-4"><h3>Student documents</h3>
    <label>Removal reason<input className="input-dark" value={reason} onChange={e=>setReason(e.target.value)} maxLength={500}/></label>
    {records.documents.map(d=><div key={d.id}>{d.name} <button className="btn btn-outline" disabled={!reason.trim()} onClick={()=>remove(d)}>Remove {d.kind}</button></div>)}
    {records.jobs.map(j=><p key={j._id}>{j.kind} · {j.status} · {j.detail}</p>)}<p role="status">{message}</p></section>;
}
