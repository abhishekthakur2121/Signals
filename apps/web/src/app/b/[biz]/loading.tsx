export default function Loading() {
  return (
    <div className="page" aria-busy="true" aria-label="Loading">
      <div className="skel" style={{ width: 220, height: 22 }} />
      <div className="kpis">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="kpi">
            <div className="skel" style={{ width: '60%', height: 10 }} />
            <div className="skel" style={{ width: '40%', height: 22, marginTop: 6 }} />
            <div className="skel" style={{ width: '50%', height: 10, marginTop: 6 }} />
          </div>
        ))}
      </div>
      <div className="split">
        <div className="card" style={{ height: 300, padding: 16 }}><div className="skel" style={{ width: 160, height: 12 }} /><div className="skel" style={{ height: 220, marginTop: 16 }} /></div>
        <div className="card" style={{ height: 300, padding: 16 }}><div className="skel" style={{ width: 120, height: 12 }} />{[0, 1, 2, 3, 4].map((i) => <div key={i} className="skel" style={{ height: 14, marginTop: 22 }} />)}</div>
      </div>
    </div>
  );
}
