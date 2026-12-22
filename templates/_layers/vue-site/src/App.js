import { defineComponent, h } from "./vue.js";
import ContactSection from "./components/ContactSection.js";
import FeaturesSection from "./components/FeaturesSection.js";
import HeroSection from "./components/HeroSection.js";
import QuotesSection from "./components/QuotesSection.js";
import SiteFooter from "./components/SiteFooter.js";
import SiteHeader from "./components/SiteHeader.js";
import TextSection from "./components/TextSection.js";

/** Section type (from src/content/site.json) → component. */
export const SECTION_COMPONENTS = {
  features: FeaturesSection,
  text: TextSection,
  quotes: QuotesSection,
  contact: ContactSection,
};

export default defineComponent({
  name: "App",
  props: { content: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { site, navigation, hero, sections, footer } = props.content;
      return [
        h("a", { class: "skip-link", href: "#main" }, "Skip to content"),
        h(SiteHeader, { site, navigation }),
        h("main", { id: "main" }, [
          h(HeroSection, { hero }),
          ...sections.map((section) =>
            h(SECTION_COMPONENTS[section.type], { key: section.id, section }),
          ),
        ]),
        h(SiteFooter, { site, footer }),
      ];
    };
  },
});
