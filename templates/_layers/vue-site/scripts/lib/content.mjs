// Site content model and validation. Shared by the build, the tests, and (through the build) the
// browser, so a content mistake fails the build instead of shipping a broken page.

import { readFile } from "node:fs/promises";

export const SECTION_TYPES = ["features", "text", "quotes", "contact"];

const ID = /^[a-z][a-z0-9-]{0,47}$/;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_ASSET = /^\/(?!\/)[A-Za-z0-9._/-]+$/;

export async function loadContent(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/** Returns a list of problems; an empty list means the content is valid. */
export function validateContent(content) {
  const problems = [];
  const text = (value, where, max = 2_000) => {
    if (typeof value !== "string" || value.trim() === "") problems.push(`${where} is required`);
    else if (value.length > max) problems.push(`${where} is longer than ${max} characters`);
  };
  const list = (value, where) => {
    if (!Array.isArray(value)) {
      problems.push(`${where} must be a list`);
      return [];
    }
    return value;
  };
  const image = (value, where) => {
    if (typeof value !== "object" || value === null) {
      problems.push(`${where} is required`);
      return;
    }
    if (typeof value.src !== "string" || !LOCAL_ASSET.test(value.src)) {
      problems.push(`${where}.src must be a local path such as /images/hero.svg`);
    }
    text(value.alt, `${where}.alt`, 300);
  };

  if (typeof content !== "object" || content === null) return ["content must be an object"];
  const { site, navigation, hero, sections, footer } = content;

  if (typeof site !== "object" || site === null) problems.push("site is required");
  else {
    text(site.name, "site.name", 120);
    text(site.tagline, "site.tagline", 200);
    text(site.description, "site.description", 300);
    if (typeof site.language !== "string" || !LANGUAGE.test(site.language)) {
      problems.push("site.language must be a language tag such as en or en-GB");
    }
    if (typeof site.url !== "string" || !/^https?:\/\/[^\s]+$/.test(site.url)) {
      problems.push("site.url must be an absolute http(s) URL");
    }
  }

  const ids = new Set();
  for (const [index, section] of list(sections, "sections").entries()) {
    const where = `sections[${index}]`;
    if (typeof section?.id !== "string" || !ID.test(section.id)) {
      problems.push(`${where}.id must be lowercase letters, digits, and dashes`);
    } else if (ids.has(section.id)) problems.push(`${where}.id "${section.id}" is used twice`);
    else ids.add(section.id);
    if (!SECTION_TYPES.includes(section?.type)) {
      problems.push(`${where}.type must be one of ${SECTION_TYPES.join(", ")}`);
      continue;
    }
    text(section.heading, `${where}.heading`, 200);
    if (section.type === "features" || section.type === "quotes") {
      const items = list(section.items, `${where}.items`);
      if (items.length === 0) problems.push(`${where}.items must not be empty`);
      for (const [i, item] of items.entries()) {
        if (section.type === "features") {
          text(item?.title, `${where}.items[${i}].title`, 120);
          text(item?.description, `${where}.items[${i}].description`, 600);
        } else {
          text(item?.quote, `${where}.items[${i}].quote`, 600);
          text(item?.author, `${where}.items[${i}].author`, 120);
        }
      }
    }
    if (section.type === "text") {
      const paragraphs = list(section.paragraphs, `${where}.paragraphs`);
      if (paragraphs.length === 0) problems.push(`${where}.paragraphs must not be empty`);
      paragraphs.forEach((p, i) => text(p, `${where}.paragraphs[${i}]`));
    }
    if (section.type === "contact") {
      if (typeof section.email !== "string" || !EMAIL.test(section.email)) {
        problems.push(`${where}.email must be an email address`);
      }
    }
  }

  if (typeof hero !== "object" || hero === null) problems.push("hero is required");
  else {
    text(hero.heading, "hero.heading", 160);
    text(hero.subheading, "hero.subheading", 400);
    image(hero.image, "hero.image");
    if (hero.primaryAction) {
      text(hero.primaryAction.label, "hero.primaryAction.label", 60);
      if (!ids.has(hero.primaryAction.target)) {
        problems.push(
          `hero.primaryAction.target "${hero.primaryAction.target}" is not a section id`,
        );
      }
    }
  }

  for (const [index, link] of list(navigation, "navigation").entries()) {
    text(link?.label, `navigation[${index}].label`, 60);
    if (!ids.has(link?.target)) {
      problems.push(`navigation[${index}].target "${link?.target}" is not a section id`);
    }
  }

  if (typeof footer !== "object" || footer === null) problems.push("footer is required");
  else text(footer.text, "footer.text", 300);

  return problems;
}

/** Local asset paths referenced by the content (for the build's missing-asset check). */
export function contentAssets(content) {
  return [content.hero?.image?.src].filter((src) => typeof src === "string");
}
