import type { ProjectManagerOutput } from "@atlas/contracts";

/**
 * Deterministic sample outputs for tests and `AI_PROVIDER=fake` offline development.
 * They are clearly labelled as samples so they are never mistaken for real agent work.
 */

export function sampleClarificationOutput(): ProjectManagerOutput {
  return {
    kind: "clarification_needed",
    summary: "[sample] A marketing website for a boutique hotel; key details are missing.",
    clarification: {
      knownFacts: ["The client is a boutique hotel.", "They want a responsive marketing website."],
      questions: [
        {
          id: "Q1",
          question: "Should guests be able to book rooms online, or only send inquiries?",
          reason: "Online booking needs a booking engine integration and changes scope.",
          priority: "blocking",
          suggestedDefault: null,
        },
        {
          id: "Q2",
          question: "Who will update room descriptions and photos after launch?",
          reason: "Determines whether an admin content area is required.",
          priority: "important",
          suggestedDefault: "Hotel staff via a simple admin area",
        },
      ],
    },
    requirements: null,
    plan: null,
    template: null,
  };
}

export function samplePlanOutput(): ProjectManagerOutput {
  return {
    kind: "plan",
    summary:
      "[sample] Responsive marketing site for a boutique hotel with inquiries and admin-managed content.",
    clarification: null,
    requirements: {
      goals: ["Generate direct booking inquiries", "Showcase rooms and location"],
      targetAudience: ["Leisure travellers", "Couples planning short stays"],
      functional: [
        {
          id: "FR-1",
          title: "Room listings",
          description: "List rooms with photos, amenities, and indicative rates.",
          priority: "must",
          source: "brief",
        },
        {
          id: "FR-2",
          title: "Inquiry form",
          description: "Visitors submit an inquiry with dates, guests, and contact details.",
          priority: "must",
          source: "brief",
        },
        {
          id: "FR-3",
          title: "Admin-managed content",
          description: "Staff edit room details and gallery images without a developer.",
          priority: "should",
          source: "brief",
        },
      ],
      nonFunctional: [
        {
          id: "NFR-1",
          category: "accessibility",
          description: "Meets WCAG 2.2 AA on all public pages.",
          source: "assumption",
        },
      ],
      assumptions: [
        {
          id: "A-1",
          statement: "Inquiries are emailed to the hotel; no payment is taken online.",
          impactIfWrong: "A booking engine and payment integration would be required.",
        },
      ],
      exclusions: ["Online payments", "Production deployment"],
      risks: [
        {
          id: "R-1",
          description: "Room photography may not be ready in time.",
          likelihood: "medium",
          impact: "medium",
          mitigation: "Use licensed placeholders and track photo delivery as a dependency.",
        },
      ],
      openQuestions: ["Preferred languages for the site?"],
    },
    plan: {
      milestones: [
        {
          id: "M1",
          title: "Design",
          description: "Sitemap, page layouts, and design tokens.",
          deliverables: ["Sitemap", "Page specifications"],
        },
        {
          id: "M2",
          title: "Build and verify",
          description: "Implement, test, and review the site.",
          deliverables: ["Working site", "QA report"],
        },
      ],
      tasks: [
        {
          id: "T1",
          title: "Design sitemap and page layouts",
          description: "Define pages, navigation, and responsive layouts.",
          suggestedRole: "ui-ux-designer",
          milestoneId: "M1",
          dependsOn: [],
          acceptanceCriteria: ["Every in-scope page has a layout specification"],
        },
        {
          id: "T2",
          title: "Implement pages and inquiry form",
          description: "Build the responsive pages and a validated inquiry form.",
          suggestedRole: "full-stack-developer",
          milestoneId: "M2",
          dependsOn: ["T1"],
          acceptanceCriteria: ["Inquiry submissions are validated and delivered"],
        },
        {
          id: "T3",
          title: "Browser QA",
          description: "Test key journeys on mobile and desktop.",
          suggestedRole: "qa-engineer",
          milestoneId: "M2",
          dependsOn: ["T2"],
          acceptanceCriteria: ["Every acceptance criterion has a pass/fail result"],
        },
      ],
    },
    template: {
      templateId: "vue-node",
      rationale:
        "[sample] FR-2 needs a validated inquiry form submitted to a server; vue-node provides a contact form and API. FR-3 (admin-managed content) is not covered: content is edited in the repository (see R-1 and A-1).",
    },
  };
}
