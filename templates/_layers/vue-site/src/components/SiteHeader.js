import { defineComponent, h, ref } from "../vue.js";

export default defineComponent({
  name: "SiteHeader",
  props: { site: { type: Object, required: true }, navigation: { type: Array, required: true } },
  setup(props) {
    const open = ref(false);
    return () =>
      h("header", { class: "site-header" }, [
        h("div", { class: "container header-inner" }, [
          h("a", { class: "brand", href: "#main" }, props.site.name),
          h(
            "button",
            {
              class: "nav-toggle",
              type: "button",
              "aria-expanded": String(open.value),
              "aria-controls": "site-nav",
              onClick: () => {
                open.value = !open.value;
              },
            },
            "Menu",
          ),
          h(
            "nav",
            { id: "site-nav", class: ["site-nav", { open: open.value }], "aria-label": "Main" },
            h(
              "ul",
              props.navigation.map((link) =>
                h(
                  "li",
                  { key: link.target },
                  h(
                    "a",
                    {
                      href: `#${link.target}`,
                      onClick: () => {
                        open.value = false;
                      },
                    },
                    link.label,
                  ),
                ),
              ),
            ),
          ),
        ]),
      ]);
  },
});
