import { useEffect, useState, type FormEvent } from "react";
import { BrowserRouter, Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router";
import { api, ApiError } from "./api";
import { Icon } from "./components/Icon";
import { Loading } from "./components/ui";
import { AgendaPage } from "./pages/Agenda";
import { CampaignsPage } from "./pages/Campaigns";
import { ControlPage } from "./pages/Control";
import { DashboardPage } from "./pages/Dashboard";
import { IdeasPage } from "./pages/Ideas";
import { LoginPage } from "./pages/Login";
import { MarketPage } from "./pages/Market";
import { NotesPage } from "./pages/Notes";
import { ProjectsPage } from "./pages/Projects";
import { SearchPage } from "./pages/Search";
import { SecretaryPage } from "./pages/Secretary";
import { SeoPage } from "./pages/Seo";
import { SettingsPage } from "./pages/Settings";
import { TasksPage } from "./pages/Tasks";
import { AppProvider, useApp } from "./state";
import { roleLabel, type Me } from "./types";

type NavItem = { to: string; label: string; icon: string };

// Menu em grupos: o que é do dia a dia primeiro, depois as ferramentas do negócio.
const navGroups: { title: string; items: NavItem[] }[] = [
  {
    title: "Organização",
    items: [
      { to: "/", label: "Painel", icon: "home" },
      { to: "/tarefas", label: "Tarefas", icon: "check" },
      { to: "/projetos", label: "Projetos", icon: "folder" },
      { to: "/agenda", label: "Agenda", icon: "calendar" },
      { to: "/ideias", label: "Ideias", icon: "bulb" },
      { to: "/anotacoes", label: "Anotações", icon: "sticky" },
    ],
  },
  {
    title: "Negócio",
    items: [
      { to: "/controle", label: "Controle anual", icon: "table" },
      { to: "/campanhas", label: "Campanhas", icon: "chart" },
      { to: "/mercado", label: "Mercado", icon: "map" },
      { to: "/seo", label: "SEO", icon: "globe" },
    ],
  },
  {
    title: "Ferramentas",
    items: [{ to: "/secretaria", label: "Secretária", icon: "notes" }],
  },
];
const nav = navGroups.flatMap((g) => g.items);
/** Atalhos fixos na barra de baixo do celular; o resto fica em "Mais". */
const mobilePrimary = ["/", "/tarefas", "/agenda", "/anotacoes"];
/** Telas de planilha e quadro usam a largura toda da janela. */
const widePaths = ["/controle", "/campanhas", "/anotacoes", "/mercado"];

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      api
        .get<Me>("/api/me")
        .then(setMe)
        .catch((e: ApiError) => (e.status === 401 || e.status === 403 ? setMe(null) : setFailed(e.message)));
    load();
    const onUnauthorized = () => setMe(null);
    window.addEventListener("central:unauthorized", onUnauthorized);
    return () => window.removeEventListener("central:unauthorized", onUnauthorized);
  }, []);

  if (failed) return <main className="login"><p className="error-note">{failed}</p></main>;
  if (me === undefined) return <main className="login"><Loading /></main>;
  if (me === null) return <LoginPage />;

  return (
    <AppProvider me={me}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<DashboardPage />} />
            <Route path="tarefas" element={<TasksPage />} />
            <Route path="projetos" element={<ProjectsPage />} />
            <Route path="ideias" element={<IdeasPage />} />
            <Route path="anotacoes" element={<NotesPage />} />
            <Route path="agenda" element={<AgendaPage />} />
            <Route path="controle" element={<ControlPage />} />
            <Route path="mercado" element={<MarketPage />} />
            <Route path="secretaria" element={<SecretaryPage />} />
            <Route path="seo" element={<SeoPage />} />
            <Route path="campanhas" element={<CampaignsPage />} />
            <Route path="busca" element={<SearchPage />} />
            <Route path="configuracoes" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </AppProvider>
  );
}

function Layout() {
  const { me } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const [moreOpen, setMoreOpen] = useState(false);

  // Fecha o menu "Mais" ao trocar de tela e com Esc.
  useEffect(() => setMoreOpen(false), [location.pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMoreOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim()) navigate(`/busca?q=${encodeURIComponent(q.trim())}`);
  };
  const logout = async () => {
    await fetch("/auth/logout", { method: "POST" });
    window.location.href = "/";
  };

  const wide = widePaths.some((p) => location.pathname.startsWith(p));
  const primary = nav.filter((n) => mobilePrimary.includes(n.to));
  const inMore = !primary.some((n) => (n.to === "/" ? location.pathname === "/" : location.pathname.startsWith(n.to)));
  const mark = (size: number) => (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32" width={size} height={size}>
        <path d="M9 16.5l4.5 4.5L23 11.5" stroke="currentColor" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );

  return (
    <div className="shell">
      <aside className="sidebar">
        <NavLink to="/" className="brand" title="Central">
          {mark(20)}
          <span className="brand-name">Central</span>
        </NavLink>
        <nav className="side-nav" aria-label="Principal">
          {navGroups.map((g) => (
            <div className="side-group" key={g.title}>
              <span className="side-group-title">{g.title}</span>
              {g.items.map((n) => (
                <NavLink key={n.to} to={n.to} end={n.to === "/"} title={n.label}>
                  <Icon name={n.icon} /> <span className="side-label">{n.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <NavLink to="/configuracoes" className="side-settings" title="Configurações">
          <Icon name="settings" /> <span className="side-label">Configurações</span>
        </NavLink>
        <div className="side-foot">
          <div className="who">
            <span className="who-name">{me.user.name ?? me.user.email}</span>
            <span className="muted small">{roleLabel[me.workspace.role]}</span>
          </div>
          <button type="button" className="icon-btn" onClick={logout} aria-label="Sair" title="Sair">
            <Icon name="logout" />
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <NavLink to="/" className="brand topbar-brand" aria-label="Painel">
            {mark(18)}
          </NavLink>
          <form className="search-box" onSubmit={search} role="search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="Buscar tarefas, projetos, ideias, anotações…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar" />
          </form>
        </header>
        <main className={wide ? "content wide" : "content"}>
          <Outlet />
        </main>
      </div>

      <nav className="bottom-nav" aria-label="Principal">
        {primary.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === "/"}>
            <Icon name={n.icon} size={20} />
            <span>{n.label}</span>
          </NavLink>
        ))}
        <button type="button" className={inMore || moreOpen ? "active" : undefined} onClick={() => setMoreOpen((v) => !v)} aria-expanded={moreOpen} aria-controls="more-sheet">
          <Icon name="menu" size={20} />
          <span>Mais</span>
        </button>
      </nav>

      {moreOpen && (
        <div className="more-backdrop" onClick={() => setMoreOpen(false)}>
          <div className="more-sheet" id="more-sheet" role="dialog" aria-label="Todas as telas" onClick={(e) => e.stopPropagation()}>
            <div className="more-head">
              <div className="who">
                <span className="who-name">{me.user.name ?? me.user.email}</span>
                <span className="muted small">{roleLabel[me.workspace.role]}</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setMoreOpen(false)} aria-label="Fechar">
                <Icon name="x" />
              </button>
            </div>
            {navGroups.map((g) => (
              <section key={g.title} className="more-group">
                <h2 className="side-group-title">{g.title}</h2>
                <div className="more-grid">
                  {g.items.map((n) => (
                    <NavLink key={n.to} to={n.to} end={n.to === "/"}>
                      <Icon name={n.icon} size={20} />
                      <span>{n.label}</span>
                    </NavLink>
                  ))}
                </div>
              </section>
            ))}
            <div className="more-foot">
              <NavLink to="/configuracoes" className="btn btn-ghost">
                <Icon name="settings" /> Configurações
              </NavLink>
              <button type="button" className="btn btn-ghost" onClick={logout}>
                <Icon name="logout" /> Sair
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
