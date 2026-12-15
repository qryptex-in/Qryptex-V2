export interface ChatPromptItem {
  topic: string;
  prompt: string;
}

const DEFAULT_PROMPTS: readonly ChatPromptItem[] = [
  {
    topic: "Cybersecurity",
    prompt: "What cybersecurity assessments and DevSecOps services does Qryptex offer?",
  },
  {
    topic: "Enterprise AI",
    prompt: "How does Qryptex build private Enterprise RAG without data leaks?",
  },
  {
    topic: "Post-Quantum",
    prompt: "How can our organization prepare for post-quantum cryptography?",
  },
  {
    topic: "Engagements",
    prompt: "How do discovery calls and custom engineering engagements work?",
  },
];

const ROUTE_PROMPTS: ReadonlyArray<{
  match: string;
  prompts: readonly ChatPromptItem[];
}> = [
  {
    match: "/services/cybersecurity",
    prompts: [
      {
        topic: "Penetration testing",
        prompt: "What is covered in a Qryptex application and API security audit?",
      },
      {
        topic: "Zero trust",
        prompt: "How do you architect Zero Trust and cloud security posture controls?",
      },
      {
        topic: "Post-quantum",
        prompt: "Explain Qryptex's post-quantum cryptography readiness approach.",
      },
      {
        topic: "DevSecOps",
        prompt: "How do you embed DevSecOps into existing CI/CD pipelines?",
      },
    ],
  },
  {
    match: "/services/ai-solutions",
    prompts: [
      {
        topic: "Private RAG",
        prompt: "How do you deploy Enterprise RAG within a private cloud or VPC?",
      },
      {
        topic: "Autonomous agents",
        prompt: "What operational workflows can Qryptex autonomous agents automate?",
      },
      {
        topic: "AI governance",
        prompt: "How do you mitigate hallucinations and enforce zero data retention?",
      },
      {
        topic: "Document intelligence",
        prompt: "How does Qryptex extract structured data from PDFs and contracts?",
      },
    ],
  },
  {
    match: "/services/software-engineering",
    prompts: [
      {
        topic: "Architecture",
        prompt: "How does Qryptex design resilient cloud-native backends and APIs?",
      },
      {
        topic: "Modernization",
        prompt: "How do you modernize legacy systems without disrupting operations?",
      },
      {
        topic: "Security-first",
        prompt: "What secure-by-design practices are built into your delivery lifecycle?",
      },
      {
        topic: "Timeline",
        prompt: "How long does a typical custom software engagement take?",
      },
    ],
  },
  {
    match: "/services/custom-technology-solutions",
    prompts: [
      {
        topic: "Bespoke platforms",
        prompt: "When should an enterprise choose a custom platform over off-the-shelf SaaS?",
      },
      {
        topic: "Interoperability",
        prompt: "How does Qryptex integrate fragmented internal tools and data silos?",
      },
      {
        topic: "Discovery",
        prompt: "What happens during a Qryptex strategic technology discovery?",
      },
      {
        topic: "Security",
        prompt: "How are compliance and access controls built into custom internal tools?",
      },
    ],
  },
  {
    match: "/contact",
    prompts: [
      {
        topic: "Consultation",
        prompt: "What details help Qryptex prepare for an initial technical discovery call?",
      },
      {
        topic: "Response time",
        prompt: "What happens after I submit a project inquiry to Qryptex?",
      },
      {
        topic: "Scope",
        prompt: "Can Qryptex handle both a security audit and custom platform build?",
      },
      {
        topic: "Confidentiality",
        prompt: "How does Qryptex protect sensitive architecture details during discovery?",
      },
    ],
  },
];

/**
 * Returns route-appropriate starter prompts so the assistant immediately
 * reflects the page context the visitor is reading.
 */
export function getPromptsForPath(pathname: string): readonly ChatPromptItem[] {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const found = ROUTE_PROMPTS.find((entry) => normalized === entry.match);
  return found ? found.prompts : DEFAULT_PROMPTS;
}

export function formatMessageTime(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return "";
  }
}
