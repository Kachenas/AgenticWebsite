import { defineComponent, h, reactive, ref } from "../vue.js";

/** Contact form posting to the site's own API (`POST /api/contact`). */
export default defineComponent({
  name: "ContactSection",
  props: { section: { type: Object, required: true } },
  setup(props) {
    const form = reactive({ name: "", email: "", message: "" });
    const errors = ref({});
    const status = ref("idle");

    async function submit(event) {
      event.preventDefault();
      status.value = "sending";
      errors.value = {};
      try {
        const response = await fetch("/api/contact", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(form),
        });
        if (response.status === 202) {
          status.value = "sent";
          Object.assign(form, { name: "", email: "", message: "" });
          return;
        }
        const body = await response.json().catch(() => ({}));
        errors.value = body.errors ?? {};
        status.value = "error";
      } catch {
        status.value = "error";
      }
    }

    const field = (name, label, type) => {
      const id = `contact-${name}`;
      const error = errors.value[name];
      const control = type === "textarea" ? "textarea" : "input";
      return h("label", { for: id }, [
        label,
        h(control, {
          id,
          name,
          ...(control === "input" ? { type } : { rows: 5 }),
          required: true,
          value: form[name],
          "aria-invalid": error ? "true" : undefined,
          "aria-describedby": error ? `${id}-error` : undefined,
          onInput: (e) => {
            form[name] = e.target.value;
          },
        }),
        error ? h("span", { id: `${id}-error`, class: "form-status error" }, error) : null,
      ]);
    };

    return () => {
      const { id, heading, intro, email } = props.section;
      return h("section", { id, class: "section", "aria-labelledby": `${id}-heading` }, [
        h("div", { class: "container prose" }, [
          h("h2", { id: `${id}-heading` }, heading),
          intro ? h("p", intro) : null,
          h("form", { class: "form", novalidate: true, onSubmit: submit }, [
            field("name", "Name", "text"),
            field("email", "Email", "email"),
            field("message", "Message", "textarea"),
            h(
              "button",
              { class: "button", type: "submit", disabled: status.value === "sending" },
              "Send",
            ),
            h("p", { class: "form-status", role: "status", "aria-live": "polite" }, [
              status.value === "sent" ? "Thank you — we will reply soon." : "",
              status.value === "error" && Object.keys(errors.value).length === 0
                ? `Sorry, sending failed. Email ${email} instead.`
                : "",
            ]),
          ]),
        ]),
      ]);
    };
  },
});
