import { useState } from 'react';
import { apiRequest } from '../api/index.js';
import { useAuth } from '../contexts/AuthContext.jsx';

const fields = { graduationYear: 'Graduation year', gpa: 'GPA', gpaScale: 'GPA scale', attendanceOverall: 'Attendance (%)' };
export default function AcademicReview({ profile, reload }) {
  const { user } = useAuth();
  const [message, setMessage] = useState('');
  const student = profile?.userId;
  if (!student) return null;
  const allowed = user?.role === 'admin' || (user?.role === 'faculty' && user.facultyLevel !== 'coordinator' && String(student.advisorId) === String(user._id || user.id));
  async function verify(field) {
    try {
      await apiRequest('/profile/' + student._id + '/academic-verification', { method: 'PUT', body: JSON.stringify({ values: { [field]: profile[field] } }) });
      await reload(); setMessage('Verification saved.');
    } catch (error) { setMessage(error.message); }
  }
  return <section className="card p-4"><h3>Academic verification</h3>{Object.entries(fields).map(([field,label]) => {
    const v = profile.academicVerification?.[field];
    const verified = v?.verifiedBy && v.value === profile[field];
    return <div key={field}>{label} · {profile[field] ?? 'Missing'} · {verified ? 'Verified' : 'Verification required'}{' '}
      {allowed && !verified && profile[field] != null && <button className="btn btn-outline" onClick={() => verify(field)}>Verify {label} against records</button>}</div>;
  })}<p role="status">{message}</p></section>;
}
