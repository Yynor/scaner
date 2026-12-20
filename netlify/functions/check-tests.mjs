import { load } from "cheerio";
import makeFetchCookie from "fetch-cookie";
import { CookieJar } from "tough-cookie";
import { getStore } from "@netlify/blobs";

const origin = "https://p.mrsu.ru";
const loginUrl = `${origin}/Account/Login?ReturnUrl=%2FPortfolio%2FMain.aspx`;
const mainUrl = `${origin}/Portfolio/Main.aspx`;

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Не задана переменная ${name}`);
  return value;
}

async function readCount() {
  // На время этой проверки сохраняем cookies между запросами, как браузер.
  const session = makeFetchCookie(fetch, new CookieJar());
  const page = await session(loginUrl);
  if (!page.ok) throw new Error(`Страница входа: HTTP ${page.status}`);

  const $ = load(await page.text());
  const user = $("#MainContent_UserName");
  const pass = $("#MainContent_Password");
  const form = pass.closest("form");
  if (!form.length || !user.attr("name") || !pass.attr("name")) {
    throw new Error("Не нашёл ожидаемую форму входа ЭИОС");
  }

  const action = new URL(form.attr("action") || page.url, page.url);
  if (action.origin !== origin) throw new Error("Неожиданный адрес формы входа");

  const data = new URLSearchParams();
  // В ASP.NET у формы могут быть обязательные скрытые поля.
  form.find('input[type="hidden"][name]').each((_, el) => {
    data.append($(el).attr("name"), $(el).attr("value") || "");
  });
  data.set(user.attr("name"), env("MRSU_USER"));
  data.set(pass.attr("name"), env("MRSU_PASS"));
  const submit = form.find('input[type="submit"], button[type="submit"]').first();
  if (submit.attr("name")) data.set(submit.attr("name"), submit.attr("value") || "");

  // Не пересылаем POST с паролем по редиректу.
  const auth = await session(action, {
    method: "POST",
    body: data,
    redirect: "manual"
  });
  if (auth.status >= 400) throw new Error(`Вход: HTTP ${auth.status}`);

  const main = await session(mainUrl);
  if (!main.ok) throw new Error(`Кабинет: HTTP ${main.status}`);
  const doc = load(await main.text());
  if (doc("#MainContent_Password").length) {
    throw new Error("Портал вернул форму входа вместо кабинета");
  }

  // Ищем по адресу ссылки, а не по ID: ASP.NET может поменять ID.
  const link = doc('a[href]').filter((_, a) => {
    const path = new URL(doc(a).attr("href"), main.url).pathname;
    return /\/Learning\/Test\/Items\/?$/i.test(path);
  }).first();

  if (!link.length) {
    throw new Error("В HTML кабинета нет ссылки «Тесты» — проверь страницу или подгрузку через JS");
  }
  const badge = link.find("span.badge").first();
  // Предположение: при нуле портал оставляет ссылку, но убирает значок.
  if (!badge.length) return 0;
  const text = badge.text().trim();
  if (!/^\d+$/.test(text)) throw new Error("В значке тестов не целое число");
  return Number(text);
}

async function notify(text) {
  const res = await fetch(
    `https://api.telegram.org/bot${env("TG_TOKEN")}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env("TG_CHAT_ID"), text })
    }
  );
  if (!res.ok) throw new Error(`Telegram: HTTP ${res.status}`);
}

export default async () => {
  const count = await readCount();
  const store = getStore({ name: "eios-monitor", consistency: "strong" });
  const old = await store.get("tests");

  if (old !== String(count)) {
    const message = old === null
      ? `Монитор ЭИОС запущен. Счётчик «Тесты»: ${count}.`
      : `ЭИОС: счётчик «Тесты» изменился: ${old} → ${count}.`;
    await notify(message);
    // Запоминаем число только после успешной отправки.
    await store.set("tests", String(count));
  }
};