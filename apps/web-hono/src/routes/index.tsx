import { createFileRoute, Link } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { Button, Card, CardContent } from "@monorepo-template/web-ui";
import { tokens } from "@monorepo-template/tokens/tokens.stylex";
import { CheckCircle2, ArrowRight, Layers, Shield, Smartphone } from "lucide-react";

export const Route = createFileRoute("/")({
  component: HomePage,
});

const styles = stylex.create({
  page: {
    minHeight: "100svh",
    backgroundImage: "linear-gradient(to bottom, var(--background), var(--muted))",
  },
  section: {
    marginInline: "auto",
    maxWidth: "1152px",
    paddingInline: tokens.space4,
    paddingBlock: tokens.space10,
  },
  hero: {
    marginInline: "auto",
    maxWidth: "896px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.space6,
    textAlign: "center",
  },
  heroTitle: {
    margin: 0,
    fontSize: tokens.fontSizeDisplay,
    lineHeight: tokens.lineHeightDisplay,
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--foreground)",
  },
  heroAccent: {
    display: "block",
    marginTop: tokens.space2,
    color: "var(--primary)",
  },
  lead: {
    margin: 0,
    maxWidth: "672px",
    fontSize: tokens.fontSizeTitle3,
    lineHeight: tokens.lineHeightTitle3,
    color: "var(--muted-foreground)",
  },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: tokens.space2,
  },
  chip: {
    paddingInline: tokens.space3,
    paddingBlock: "4px",
    fontSize: tokens.fontSizeMicro,
    fontWeight: tokens.fontWeightMedium,
    borderRadius: tokens.radiusPill,
    border: "1px solid var(--border)",
    backgroundColor: "var(--muted)",
    color: "var(--muted-foreground)",
  },
  ctas: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: tokens.space3,
  },
  ctaButton: {
    fontSize: tokens.fontSizeTitle3,
  },
  arrow: {
    marginLeft: tokens.space2,
  },
  sectionTitle: {
    margin: 0,
    marginBottom: tokens.space8,
    textAlign: "center",
    fontSize: tokens.fontSizeTitle1,
    lineHeight: tokens.lineHeightTitle1,
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--foreground)",
  },
  grid: {
    display: "grid",
    gap: tokens.space6,
    gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
  },
  featureBody: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space4,
    padding: tokens.space6,
  },
  iconBox: {
    display: "flex",
    width: "48px",
    height: "48px",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--accent)",
    color: "var(--primary)",
  },
  featureTitle: {
    margin: 0,
    fontSize: tokens.fontSizeTitle2,
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--foreground)",
  },
  muted: {
    margin: 0,
    color: "var(--muted-foreground)",
  },
  ctaCard: {
    marginInline: "auto",
    maxWidth: "768px",
  },
  ctaBody: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.space6,
    padding: tokens.space10,
    textAlign: "center",
  },
  footer: {
    marginInline: "auto",
    maxWidth: "1152px",
    paddingInline: tokens.space4,
    paddingBlock: tokens.space8,
    borderTop: "1px solid var(--border)",
    textAlign: "center",
    fontSize: tokens.fontSizeBodySm,
    color: "var(--muted-foreground)",
  },
});

const TECHNOLOGIES = [
  "Hono",
  "oRPC",
  "TanStack Start",
  "Better Auth",
  "Drizzle",
  "Cloudflare Workers",
];

const FEATURES = [
  {
    icon: Layers,
    title: "DDD + Hexagonal Architecture",
    body: "Clean layer separation with domain, application, and infrastructure packages. Dependency inversion built in.",
  },
  {
    icon: Shield,
    title: "Authentication Ready",
    body: "Better Auth with email/password, session management, and auth guards pre-configured across web and mobile.",
  },
  {
    icon: Smartphone,
    title: "Web + Mobile",
    body: "TanStack Start for web with Hono + oRPC API (SSR on Cloudflare Workers) and Expo for React Native mobile, sharing domain logic.",
  },
  {
    icon: CheckCircle2,
    title: "Todo CRUD Example",
    body: "A complete Todo feature demonstrating the full architecture stack from domain to UI, ready to use as a reference.",
  },
  {
    icon: Layers,
    title: "Production Deployment",
    body: "Cloudflare Workers deployment configs, CI/CD pipelines, and Turborepo for fast builds out of the box.",
  },
  {
    icon: CheckCircle2,
    title: "Developer Experience",
    body: "Bun, TypeScript, oxlint, oxfmt, husky, lint-staged, and shared configs for a smooth development workflow.",
  },
];

function HomePage() {
  const context = Route.useRouteContext();
  const { isAuthenticated } = context;

  return (
    <div {...stylex.props(styles.page)}>
      {/* Hero Section */}
      <div {...stylex.props(styles.section)}>
        <div {...stylex.props(styles.hero)}>
          <h1 {...stylex.props(styles.heroTitle)}>
            Monorepo Template
            <span {...stylex.props(styles.heroAccent)}>Built for Scale</span>
          </h1>
          <p {...stylex.props(styles.lead)}>
            A production-ready monorepo with DDD + Hexagonal Architecture, authentication,
            deployment configs, and a Todo CRUD example to get you started.
          </p>
          <div {...stylex.props(styles.chips)}>
            {TECHNOLOGIES.map((tech) => (
              <span key={tech} {...stylex.props(styles.chip)}>
                {tech}
              </span>
            ))}
          </div>

          <div {...stylex.props(styles.ctas)}>
            {isAuthenticated ? (
              <Link to="/todos">
                <Button size="lg" style={styles.ctaButton}>
                  Go to Dashboard <ArrowRight {...stylex.props(styles.arrow)} />
                </Button>
              </Link>
            ) : (
              <>
                <Link to="/auth/signup">
                  <Button size="lg" style={styles.ctaButton}>
                    Get Started <ArrowRight {...stylex.props(styles.arrow)} />
                  </Button>
                </Link>
                <Link to="/auth/login">
                  <Button size="lg" variant="outline" style={styles.ctaButton}>
                    Sign In
                  </Button>
                </Link>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Features Section */}
      <div {...stylex.props(styles.section)}>
        <h2 {...stylex.props(styles.sectionTitle)}>Everything You Need to Build Fast</h2>
        <div {...stylex.props(styles.grid)}>
          {FEATURES.map(({ icon: Icon, title, body }) => (
            <Card key={title}>
              <CardContent style={styles.featureBody}>
                <div {...stylex.props(styles.iconBox)}>
                  <Icon size={24} />
                </div>
                <h3 {...stylex.props(styles.featureTitle)}>{title}</h3>
                <p {...stylex.props(styles.muted)}>{body}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>

      {/* CTA Section */}
      <div {...stylex.props(styles.section)}>
        <Card style={styles.ctaCard}>
          <CardContent style={styles.ctaBody}>
            <h2 {...stylex.props(styles.sectionTitle)}>
              {isAuthenticated ? "Your Dashboard Awaits" : "Ready to Build?"}
            </h2>
            <p {...stylex.props(styles.lead)}>
              {isAuthenticated
                ? "Head to the dashboard to manage your todos."
                : "Sign up and explore the Todo CRUD example to see the architecture in action."}
            </p>
            <Link to={isAuthenticated ? "/todos" : "/auth/signup"}>
              <Button size="lg" style={styles.ctaButton}>
                {isAuthenticated ? "Go to Dashboard" : "Create Free Account"}{" "}
                <ArrowRight {...stylex.props(styles.arrow)} />
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>

      {/* Footer */}
      <footer {...stylex.props(styles.footer)}>
        Monorepo Template - A production-ready starting point for your next project
      </footer>
    </div>
  );
}
