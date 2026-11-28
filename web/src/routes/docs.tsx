import { createFileRoute } from "@tanstack/react-router";

import { PageShell } from "@/components/landing/PageShell";
import { pageHead } from "@/lib/seo";

export const Route = createFileRoute("/docs")({
  head: () =>
    pageHead({
      title: "Docs | Hardvoxel",
      description:
        "Install Hardvoxel on a Linux server, deploy prebuilt OCI images over HTTPS, manage secrets, and upgrade in place.",
      path: "/docs",
    }),
  component: DocsPage,
});

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="mt-4 overflow-x-auto rounded-xl border border-border bg-secondary p-5 font-mono text-[13px] leading-relaxed">
      {children}
    </pre>
  );
}

function DocsPage() {
  return (
    <PageShell>
      <section className="border-b border-border">
        <div className="mx-auto max-w-3xl px-6 py-24 md:py-32">
          <h1 className="display text-5xl md:text-7xl">Docs.</h1>
          <p className="mt-6 max-w-xl text-muted-foreground">
            Hardvoxel is a single-server appliance for prebuilt OCI images. Install the daemon and
            embedded Caddy once, then deploy over HTTPS from your project repository.
          </p>
          <p className="mt-4 max-w-xl text-sm text-muted-foreground">
            V1 preview. The core deploy, rollback, secrets, and upgrade paths are tested.
            Fresh-server TLS and migration verification are still in progress.
          </p>
        </div>
      </section>

      <section>
        <div className="mx-auto max-w-3xl px-6 py-16 md:py-24">
          <h2 className="display text-3xl">Requirements</h2>
          <ul className="mt-6 space-y-2 text-sm text-muted-foreground">
            <li>A dedicated Linux server, amd64 or arm64.</li>
            <li>Rootful Docker Engine or rootful Podman.</li>
            <li>A control-plane DNS name, such as deploy.example.com.</li>
            <li>Ports 80 and 443 reachable from the internet.</li>
          </ul>
          <p className="mt-4 text-sm text-muted-foreground">
            The installer installs pinned Hardvoxel and Caddy releases, verifies their checksums,
            and owns ports 80 and 443. Do not run another reverse proxy on the same host.
          </p>

          <h2 className="display mt-16 text-3xl">Install</h2>
          <p className="mt-6 text-sm text-muted-foreground">
            Point the control-plane hostname at the server, then run:
          </p>
          <CodeBlock>{`curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_VERSION=0.1.0 bash -s -- --control-host deploy.example.com`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            Create the first token on the server:
          </p>
          <CodeBlock>{`sudo hardvoxel admin token create --name laptop`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            The token is shown once. The installer records the control-plane hostname and starts the
            daemon and Caddy. App hostnames and the control-plane hostname must all resolve to this
            server before TLS can be issued.
          </p>

          <h2 className="display mt-16 text-3xl">Deploy a project</h2>
          <p className="mt-6 text-sm text-muted-foreground">
            Keep a <code className="font-mono text-foreground">hardvoxel.json</code> in the project
            repository:
          </p>
          <CodeBlock>{`{
  "version": 1,
  "project": "my-app",
  "services": {
    "web": {
      "image": "ghcr.io/example/my-app:1.4.0",
      "domain": "app.example.com",
      "port": 3000,
      "healthcheck": {
        "path": "/health",
        "interval": 5,
        "timeout": 3,
        "retries": 3
      }
    }
  }
}`}</CodeBlock>
          <p className="mt-6 text-sm text-muted-foreground">From your laptop:</p>
          <CodeBlock>{`hardvoxel login https://deploy.example.com
hardvoxel up
hardvoxel status`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            Hardvoxel pulls the image, starts the container without a route, waits for the health
            check, switches the Caddy route, drains the previous container, and then removes it. A
            failed health check leaves the previous version serving.
          </p>
          <p className="mt-4 text-sm text-muted-foreground">
            If the spec is unchanged and the current deployment succeeded, <code>up</code> returns
            without redeploying. Use <code>--force</code> to pull and redeploy anyway, including
            when the config uses a moving tag such as <code>latest</code>.
          </p>

          <h2 className="display mt-16 text-3xl">Commands</h2>
          <dl className="mt-6 space-y-3 text-sm text-muted-foreground">
            {[
              ["login <url>", "Store a server URL and token locally."],
              ["up [--force]", "Apply hardvoxel.json; skip unchanged, or force a redeploy."],
              ["status", "Show the project and latest deployment."],
              ["deployments", "List deployment snapshots."],
              ["logs <service>", "Follow one service's logs."],
              ["rollback <id>", "Deploy an older snapshot as the new current version."],
              ["stop", "Stop the project's containers and keep its state."],
              ["down", "Stop and remove the project's containers and network."],
              ["secret set|list|rm", "Manage local project secrets on the server."],
              ["admin token|audit|volume", "Manage tokens, audit events, and volumes."],
            ].map(([command, description]) => (
              <div
                key={command}
                className="flex flex-wrap items-baseline justify-between gap-3 border-b border-border pb-3 last:border-b-0"
              >
                <dt className="font-mono text-xs font-medium text-foreground">{command}</dt>
                <dd className="text-right">{description}</dd>
              </div>
            ))}
          </dl>

          <h2 className="display mt-16 text-3xl">Configuration</h2>
          <div className="mt-6 overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border">
                  {["Field", "Required", "Rules"].map((heading) => (
                    <th
                      key={heading}
                      className="py-3 pr-6 font-mono text-xs font-semibold uppercase tracking-widest text-muted-foreground"
                    >
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="text-muted-foreground">
                {[
                  ["version", "No", "Schema version; currently 1."],
                  ["project", "Yes", "Lowercase letters, digits, and dashes."],
                  ["services", "Yes", "At least one service."],
                  ["image", "Yes", "A prebuilt OCI image reference."],
                  ["domain", "No", "App hostname served by Caddy with automatic TLS."],
                  ["port", "With domain", "Container HTTP port for ingress."],
                  ["ports", "No", 'Host binds such as "8080:80"; loopback by default.'],
                  ["env", "No", "Object of string, number, or boolean values."],
                  ["secrets", "No", "Project-scoped secret names mounted at /run/secrets."],
                  ["volumes", "No", 'Named volumes such as "data:/data".'],
                  ["healthcheck", "No", "HTTP path, port, interval, timeout, and retries."],
                  ["resources", "No", "CPU and memory limits."],
                  ["strategy", "No", "rolling or recreate; defaults by volume use."],
                ].map(([field, required, rules]) => (
                  <tr key={field} className="border-b border-border">
                    <td className="py-3 pr-6 font-mono text-xs text-foreground">{field}</td>
                    <td className="py-3 pr-6">{required}</td>
                    <td className="py-3">{rules}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h2 className="display mt-16 text-3xl">Secrets</h2>
          <p className="mt-6 text-sm text-muted-foreground">
            Secrets are files on the server, not database rows. Set them locally on the server over
            its admin socket:
          </p>
          <CodeBlock>{`sudo hardvoxel secret set db_password --project my-app
sudo hardvoxel secret list --project my-app`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            Reference a secret from the config. It is mounted read-only at{" "}
            <code className="font-mono text-foreground">/run/secrets/db_password</code>:
          </p>
          <CodeBlock>{`"secrets": ["db_password"]
"env_from_secrets": { "DB_PASSWORD": "db_password" }`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            Existing containers keep their copy until they are redeployed. V1 has no secret
            versioning; rollback resolves the current secret values.
          </p>

          <h2 className="display mt-16 text-3xl">Upgrades</h2>
          <p className="mt-6 text-sm text-muted-foreground">
            Rerun the installer with a pinned ref. It installs a new versioned release, backs up
            SQLite, switches the current release, and restarts only the daemon. Caddy and the
            application containers keep serving traffic.
          </p>
          <CodeBlock>{`curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_VERSION=0.2.0 bash -s -- --upgrade`}</CodeBlock>
          <p className="mt-4 text-sm text-muted-foreground">
            If the new daemon does not become healthy, the installer switches back to the previous
            release and restores the state backup. Use{" "}
            <code className="font-mono text-foreground">--upgrade-binaries</code> to update Caddy
            too; that restarts Caddy and briefly interrupts ingress.
          </p>

          <h2 className="display mt-16 text-3xl">What it does not do</h2>
          <ul className="mt-6 space-y-2 text-sm text-muted-foreground">
            <li>No builds. You build and push the image.</li>
            <li>No multi-server pooling yet. V1 targets one server.</li>
            <li>No hosted service, account, or paid plan.</li>
            <li>No Kubernetes or external ingress integration.</li>
            <li>No automatic updates. Upgrades are an explicit operator action.</li>
          </ul>

          <p className="mt-12 text-sm text-muted-foreground">
            See also{" "}
            <a href="/features" className="font-medium text-foreground hover:opacity-60">
              features
            </a>{" "}
            and{" "}
            <a href="/about" className="font-medium text-foreground hover:opacity-60">
              about the project
            </a>
            .
          </p>
        </div>
      </section>
    </PageShell>
  );
}
