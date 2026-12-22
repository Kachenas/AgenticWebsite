import { defineComponent, h } from "../vue.js";

export default defineComponent({
  name: "SiteFooter",
  props: { site: { type: Object, required: true }, footer: { type: Object, required: true } },
  setup(props) {
    return () =>
      h(
        "footer",
        { class: "site-footer" },
        h("div", { class: "container" }, h("p", props.footer.text)),
      );
  },
});
