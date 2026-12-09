#!/usr/bin/env python3
"""Build the unsigned "Save to Joplin" iOS Shortcut (share sheet -> POST /api/inbox).

Usage: build-shortcut.py OUT.shortcut INBOX_URL [TOKEN_FILE]   (INBOX_URL e.g. https://notes.example.ts.net/api/inbox)
Sign it on a Mac: shortcuts sign --mode anyone --input OUT.shortcut --output "Save to Joplin.shortcut"
Without TOKEN_FILE iOS asks for the token on import (WFWorkflowImportQuestions); with it the token is baked in,
so the signed file is a secret.
Formats checked against evxnche/reader-inbox tools/make-iphone-shortcut.py and viticci's shortcuts-playground
PARAMETER_TYPES.md (form file fields).
"""
import plistlib
import sys
import uuid

OUT = sys.argv[1]
INBOX_URL = sys.argv[2]
TOKEN_VALUE = open(sys.argv[3]).read().strip() if len(sys.argv) > 3 else ""
assert not TOKEN_VALUE or TOKEN_VALUE.startswith("jw_"), "token file must hold a jw_ share token"
OBJ = "￼"  # Shortcuts' placeholder for an inline variable in a text field


def uid():
    return str(uuid.uuid4()).upper()


def text(s, attachments=None):
    """WFTextTokenString; attachments = list of (index_in_s, attachment_dict)."""
    return {
        "Value": {
            "string": s,
            "attachmentsByRange": {f"{{{i}, 1}}": a for i, a in (attachments or [])},
        },
        "WFSerializationType": "WFTextTokenString",
    }


def var(attachment):
    return {"Value": attachment, "WFSerializationType": "WFTextTokenAttachment"}


SHORTCUT_INPUT = {"Type": "ExtensionInput"}
TOKEN = {"Type": "Variable", "VariableName": "Token"}


def output(action_uuid, name):
    return {"Type": "ActionOutput", "OutputUUID": action_uuid, "OutputName": name}


def action(ident, **params):
    return {"WFWorkflowActionIdentifier": f"is.workflow.actions.{ident}", "WFWorkflowActionParameters": params}


def dict_field(items):
    return {"Value": {"WFDictionaryFieldValueItems": items}, "WFSerializationType": "WFDictionaryFieldValue"}


def text_item(key, value_token):
    return {"WFItemType": 0, "WFKey": text(key), "WFValue": value_token}


def file_item(key, attachment):
    return {
        "WFItemType": 5,
        "WFKey": text(key),
        "WFValue": {"Value": var(attachment), "WFSerializationType": "WFTokenAttachmentParameterState"},
    }


def post(*field_items, request_variable=None):
    extra = {"WFRequestVariable": var(request_variable)} if request_variable else {}
    return action(
        "downloadurl",
        UUID=uid(),
        WFURL=INBOX_URL,
        WFHTTPMethod="POST",
        ShowHeaders=True,
        WFHTTPHeaders=dict_field([text_item("Authorization", text("Bearer " + OBJ, [(7, TOKEN)]))]),
        WFHTTPBodyType="Form",
        WFFormValues=dict_field(list(field_items)),
        **extra,
    )


def if_block(condition, operand, then_actions, else_actions, subject):
    """Old-style conditional: WFCondition 4 = is, 99 = contains. Returns (actions, end_uuid)."""
    group, end_uuid = uid(), uid()
    start = action(
        "conditional",
        GroupingIdentifier=group,
        WFControlFlowMode=0,
        WFCondition=condition,
        WFConditionalActionString=text(operand),
        WFInput={"Type": "Variable", "Variable": var(subject)},
    )
    otherwise = action("conditional", GroupingIdentifier=group, WFControlFlowMode=1)
    end = action("conditional", GroupingIdentifier=group, WFControlFlowMode=2, UUID=end_uuid)
    return [start, *then_actions, otherwise, *else_actions, end], end_uuid


token_uuid, type_uuid, value_uuid = uid(), uid(), uid()
input_type = output(type_uuid, "Type")

safari_props = {name: uid() for name in ("Page URL", "Page Selection", "Name")}
safari_actions = [
    action("properties.safariwebpage", UUID=u, WFContentItemPropertyName=name, WFInput=var(SHORTCUT_INPUT))
    for name, u in safari_props.items()
]


def safari_field(key, name):
    return text_item(key, text(OBJ, [(0, output(safari_props[name], name))]))


# Safari pages: send the page URL (+ selected text, page title), the server clips it. URLs and text: `text` (the server spots a lone URL).
# Everything else (photos, PDFs, files): file parts named `file`.
text_branch, text_end = if_block(
    99, "ext", [post(text_item("text", text(OBJ, [(0, SHORTCUT_INPUT)])))],
    [post(file_item("file", SHORTCUT_INPUT), request_variable=SHORTCUT_INPUT)], input_type,
)
url_branch, url_end = if_block(
    4, "URL", [post(text_item("text", text(OBJ, [(0, SHORTCUT_INPUT)])))],
    text_branch, input_type,
)
safari_branch, safari_end = if_block(
    99, "Safari",
    [*safari_actions, post(safari_field("url", "Page URL"), safari_field("text", "Page Selection"),
                           safari_field("title", "Name"))],
    url_branch, input_type,
)

actions = [
    action("gettext", UUID=token_uuid, WFTextActionText=TOKEN_VALUE),
    action("setvariable", WFVariableName="Token", WFInput=var(output(token_uuid, "Text"))),
    action("getitemtype", UUID=type_uuid, WFInput=var(SHORTCUT_INPUT)),
    *safari_branch,
    action(
        "getvalueforkey",
        UUID=value_uuid,
        WFInput=var(output(safari_end, "If Result")),
        WFGetDictionaryValueType="Value",
        WFDictionaryKey="message",
    ),
    action(
        "notification",
        WFNotificationActionTitle="Joplin",
        WFNotificationActionBody=text(OBJ, [(0, output(value_uuid, "Dictionary Value"))]),
        WFNotificationActionSound=False,
    ),
]

shortcut = {
    "WFWorkflowClientVersion": "2607.0.2",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4282601983, "WFWorkflowIconGlyphNumber": 59511},
    "WFWorkflowImportQuestions": [] if TOKEN_VALUE else [
        {
            "ActionIndex": 0,
            "Category": "Parameter",
            "ParameterKey": "WFTextActionText",
            "DefaultValue": "",
            "Text": "Paste your Joplin share token (Joplin Web > Security > Share from iPhone).",
        }
    ],
    "WFWorkflowTypes": ["ActionExtension"],
    "WFWorkflowInputContentItemClasses": [
        "WFSafariWebPageContentItem",
        "WFURLContentItem",
        "WFStringContentItem",
        "WFRichTextContentItem",
        "WFImageContentItem",
        "WFPDFContentItem",
        "WFGenericFileContentItem",
        "WFAVAssetContentItem",
    ],
    "WFWorkflowOutputContentItemClasses": [],
    "WFWorkflowHasShortcutInputVariables": True,
    "WFWorkflowHasOutputFallback": False,
    "WFQuickActionSurfaces": [],
    # run from the Shortcuts app with no share input: save the clipboard
    "WFWorkflowNoInputBehavior": {"Name": "WFWorkflowNoInputBehaviorGetClipboard", "Parameters": {}},
    "WFWorkflowActions": actions,
}

# self-check: every If has an Otherwise and an End with the same group
groups = {}
for a in actions:
    p = a["WFWorkflowActionParameters"]
    if a["WFWorkflowActionIdentifier"].endswith("conditional"):
        groups.setdefault(p["GroupingIdentifier"], []).append(p["WFControlFlowMode"])
assert all(modes == [0, 1, 2] for modes in groups.values()), groups

with open(OUT, "wb") as f:
    plistlib.dump(shortcut, f, fmt=plistlib.FMT_BINARY)
print(f"wrote {OUT}: {len(actions)} actions, {len(groups)} If blocks -> {INBOX_URL}")
