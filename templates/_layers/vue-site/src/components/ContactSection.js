import { defineComponent, h } from "../vue.js";

/** Static contact details. Templates with a backend replace this with a form. */
export default defineComponent({
  name: "ContactSection",
  props: { section: { type: Object, required: true } },
  setup(props) {
    return () => {
      const { id, heading, intro, email, phone } = props.section;
      return h("section", { id, class: "section", "aria-labelledby": `${id}-heading` }, [
        h("div", { class: "container prose" }, [
          h("h2", { id: `${id}-heading` }, heading),
          intro ? h("p", intro) : null,
          h("p", [h("a", { class: "button", href: `mailto:${email}` }, `Email ${email}`)]),
          phone
            ? h("p", ["Phone: ", h("a", { href: `tel:${phone.replace(/\s+/g, "")}` }, phone)])
            : null,
        ]),
      ]);
    };
  },
});
