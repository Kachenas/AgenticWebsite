import { defineComponent, h } from "../vue.js";

export default defineComponent({
  name: "FeaturesSection",
  props: { section: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { id, heading, intro, items } = props.section;
      return h("section", { id, class: "section", "aria-labelledby": `${id}-heading` }, [
        h("div", { class: "container" }, [
          h("h2", { id: `${id}-heading` }, heading),
          intro ? h("p", { class: "section-intro" }, intro) : null,
          h(
            "ul",
            { class: "card-grid" },
            items.map((item) =>
              h("li", { class: "card", key: item.title }, [
                h("h3", item.title),
                h("p", item.description),
              ]),
            ),
          ),
        ]),
      ]);
    };
  },
});
