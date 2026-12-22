import { defineComponent, h } from "../vue.js";

export default defineComponent({
  name: "TextSection",
  props: { section: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { id, heading, paragraphs } = props.section;
      return h("section", { id, class: "section", "aria-labelledby": `${id}-heading` }, [
        h("div", { class: "container prose" }, [
          h("h2", { id: `${id}-heading` }, heading),
          ...paragraphs.map((text, index) => h("p", { key: index }, text)),
        ]),
      ]);
    };
  },
});
