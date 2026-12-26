/**
 * Google Apps Script bridge for Gemini Tasks. Install it at script.google.com in the account that
 * sends the tasks, set the script properties HUB_URL (public HTTPS address of the hub) and
 * BRIDGE_TOKEN (same value as vault://GEMINI_BRIDGE_TOKEN), and add a time trigger for `forwardReplies`.
 */
const REF = /\[HUB-REF:[a-z0-9-]+\]/i;
const LABEL = "hub-forwarded";

function forwardReplies() {
  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  GmailApp.search(`"HUB-REF" -label:${LABEL} newer_than:3d`).forEach((thread) => {
    const reply = thread.getMessages().filter((message) => !isOwn(message)).pop();
    if (reply && REF.test(reply.getSubject() + reply.getPlainBody())) {
      post(reply.getSubject(), reply.getPlainBody());
      thread.addLabel(label);
    }
  });
  forwardDocs();
}

/** Google Docs that Gemini created with the tag in their title. */
function forwardDocs() {
  const done = PropertiesService.getUserProperties();
  const files = DriveApp.searchFiles("title contains 'HUB-REF' and mimeType = 'application/vnd.google-apps.document'");
  while (files.hasNext()) {
    const file = files.next();
    if (done.getProperty(file.getId()) || !REF.test(file.getName())) continue;
    post(file.getName(), DocumentApp.openById(file.getId()).getBody().getText());
    done.setProperty(file.getId(), "sent");
  }
}

function isOwn(message) {
  return message.getFrom().includes(Session.getEffectiveUser().getEmail());
}

function post(subject, text) {
  const settings = PropertiesService.getScriptProperties();
  UrlFetchApp.fetch(`${settings.getProperty("HUB_URL")}/hooks/inbound/gemini_tasks`, {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: `Bearer ${settings.getProperty("BRIDGE_TOKEN")}` },
    payload: JSON.stringify({ subject, text }),
  });
}
