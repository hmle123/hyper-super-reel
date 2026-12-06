import { BrowserRouter as Router, Routes, Route } from "react-router";
import { useEffect } from "react";
import HomePage from "@/react-app/pages/Home";

// Lets the MCP server reload this tab (pointing it at the right session) once
// an editing session is finished: polls the local FFmpeg server's reload token.
function useMcpReload() {
  useEffect(() => {
    let last: number | null = null;
    const tick = async () => {
      try {
        const r = await fetch("http://localhost:3333/ui/state");
        const { token, sessionId } = await r.json();
        if (last === null) { last = token; return; }
        if (token !== last) {
          if (sessionId) localStorage.setItem("clipwise-session", JSON.stringify({ sessionId, createdAt: Date.now() }));
          window.location.reload();
        }
      } catch { /* server not running */ }
    };
    const id = setInterval(tick, 2000);
    tick();
    return () => clearInterval(id);
  }, []);
}

export default function App() {
  useMcpReload();
  return (
    <Router>
      <Routes>
        <Route path="/" element={<HomePage />} />
      </Routes>
    </Router>
  );
}
