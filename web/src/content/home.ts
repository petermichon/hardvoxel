export type HomeFaq = {
  question: string;
  answer: string;
};

export const homeFaq: HomeFaq[] = [
  {
    question: "What is Hardvoxel?",
    answer:
      "Hardvoxel is an open-source appliance for running prebuilt OCI images on a Linux server you control. A local daemon deploys containers, embedded Caddy handles domains and TLS, and a CLI talks to the daemon over HTTPS.",
  },
  {
    question: "Is this a hosting service?",
    answer:
      "No. There is no managed cloud, account, or paid plan on this site. Hardvoxel runs on a server you control.",
  },
  {
    question: "Does it build images?",
    answer:
      "No. Build and push the image with your existing tooling, then point Hardvoxel at the exact tag.",
  },
  {
    question: "Which registries can I use?",
    answer:
      "Docker Hub, GHCR, or any OCI-compliant registry. If Docker can pull the image, Hardvoxel can run it.",
  },
  {
    question: "Do I need Kubernetes?",
    answer:
      "No. Hardvoxel runs a local daemon and SQLite state on one server. There is no cluster or multi-server scheduler yet; pooling across machines is on the roadmap.",
  },
  {
    question: "What licence is it under?",
    answer:
      "The project is open source. See the repository for the licence and the current source.",
  },
];

export const homeFaqSchema = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: homeFaq.map((item) => ({
    "@type": "Question",
    name: item.question,
    acceptedAnswer: { "@type": "Answer", text: item.answer },
  })),
};
