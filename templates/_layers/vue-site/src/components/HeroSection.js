import { defineComponent, h } from "../vue.js";

export default defineComponent({
  name: "HeroSection",
  props: { hero: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { heading, subheading, primaryAction, image } = props.hero;
      return h("section", { class: "hero", "aria-labelledby": "hero-heading" }, [
        h("div", { class: "container hero-inner" }, [
          h("div", { class: "hero-copy" }, [
            h("h1", { id: "hero-heading" }, heading),
            h("p", { class: "lead" }, subheading),
            primaryAction
              ? h("a", { class: "button", href: `#${primaryAction.target}` }, primaryAction.label)
              : null,
          ]),
          h("img", {
            class: "hero-image",
            src: image.src,
            alt: image.alt,
            width: 640,
            height: 400,
          }),
        ]),
      ]);
    };
  },
});
