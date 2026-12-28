// A game's page is at `http://localhost/`, and the files of its package are beside it. A system's web view cannot be
// there. It has the same files at an address of its own, so what names one of them changes on its way to the other.

/** Of an attribute or a style sheet of the page: how the view finds it. */
export const toView = (said: string) => said.includes("http://localhost/") ? said.replace(/(^|["'(\s,])http:\/\/localhost(?=\/)/g, "$1") : said;
/** Of a style in the view: how the page knows it. */
export const toPage = (said: string) => said.includes("url(") ? said.replaceAll(`url("${new URL("/", document.baseURI)}`, 'url("http://localhost/') : said;
