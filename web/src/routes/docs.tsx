import { createFileRoute } from "@tanstack/react-router";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { PageShell } from "@/components/landing/PageShell";
import { docsBody, docsIntro, docsPreview, docsTitle } from "@/content/docs";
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

const docsComponents: Components = {
  h2: ({ children }) => <h2 className="display mt-16 text-3xl first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="display mt-10 text-2xl">{children}</h3>,
  p: ({ children }) => (
    <p className="mt-4 text-sm leading-relaxed text-muted-foreground">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="mt-4 list-disc space-y-2 pl-5 text-sm text-muted-foreground">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm text-muted-foreground">{children}</ol>
  ),
  li: ({ children }) => <li className="pl-1">{children}</li>,
  strong: ({ children }) => <strong className="font-medium text-foreground">{children}</strong>,
  a: ({ href, children }) => (
    <a
      href={href}
      className="font-medium text-foreground underline underline-offset-4 hover:opacity-60"
    >
      {children}
    </a>
  ),
  pre: ({ children }) => (
    <pre className="mt-4 overflow-x-auto rounded-xl border border-border bg-secondary p-5 font-mono text-[13px] leading-relaxed [&>code]:bg-transparent [&>code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children, className }) => (
    <code
      className={
        className
          ? `font-mono ${className}`
          : "rounded bg-secondary px-1 py-0.5 font-mono text-[0.9em] text-foreground"
      }
    >
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="mt-6 overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-left text-sm">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-border py-3 pr-6 font-mono text-xs font-semibold tracking-widest text-muted-foreground uppercase">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border-b border-border py-3 pr-6">{children}</td>,
  hr: () => <hr className="my-10 border-border" />,
};

function DocsPage() {
  return (
    <PageShell>
      <section className="border-b border-border">
        <div className="mx-auto max-w-3xl px-6 py-24 md:py-32">
          <h1 className="display text-5xl md:text-7xl">{docsTitle}</h1>
          <p className="mt-6 max-w-xl text-muted-foreground">{docsIntro}</p>
          <p className="mt-4 max-w-xl text-sm text-muted-foreground">{docsPreview}</p>
        </div>
      </section>

      <section>
        <div className="mx-auto max-w-3xl px-6 py-16 md:py-24">
          <Markdown remarkPlugins={[remarkGfm]} components={docsComponents}>
            {docsBody}
          </Markdown>
        </div>
      </section>
    </PageShell>
  );
}
