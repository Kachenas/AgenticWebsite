import { defineComponent, h } from "../vue.js";

export default defineComponent({
  name: "QuotesSection",
  props: { section: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { id, heading, items } = props.section;
      return h(
        "section",
        { id, class: "section section-alt", "aria-labelledby": `${id}-heading` },
        [
          h("div", { class: "container" }, [
            h("h2", { id: `${id}-heading` }, heading),
            h(
              "div",
              { class: "quote-grid" },
              items.map((item) =>
                h("figure", { class: "quote", key: item.author }, [
                  h("blockquote", h("p", item.quote)),
                  h("figcaption", item.author),
                ]),
              ),
            ),
          ]),
        ],
      );
    };
  },
});
