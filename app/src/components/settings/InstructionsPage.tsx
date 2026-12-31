// Settings › Instructions: what the user's chats are told, what they send them again and again, and
// the look of what agents write.

import { client } from "@/state/app";
import { BrandsSettings } from "../BrandsSettings";
import { GlobalInstructionsSettings } from "../GlobalInstructionsSettings";
import { PromptsSettings } from "../PromptsSettings";
import { heldText, OpenPanel, Row } from "./Row";
import { useAsked } from "./useAsked";

function ForAllChats() {
  const count = useAsked("instructions.get", () => client.call("instructions.get", {})).answer?.instructions.length;
  return (
    <Row id="instruction-new">
      <OpenPanel id="instruction-new">{heldText(count, "instruction")}</OpenPanel>
    </Row>
  );
}

function SavedMessages() {
  const count = useAsked("prompts.list", () => client.call("prompts.list", {})).answer?.length;
  return (
    <Row id="prompt-new">
      <OpenPanel id="prompt-new">{heldText(count, "message")}</OpenPanel>
    </Row>
  );
}

function Brands() {
  const count = useAsked("brands.list", () => client.call("brands.list", {})).answer?.brands.length;
  return (
    <Row id="brands-settings">
      <OpenPanel id="brands-settings">{heldText(count, "brand")}</OpenPanel>
    </Row>
  );
}

export const instructionsRows = {
  "instruction-new": ForAllChats,
  "prompt-new": SavedMessages,
  "brands-settings": Brands,
};

export const instructionsPanels = {
  "instruction-new": GlobalInstructionsSettings,
  "prompt-new": PromptsSettings,
  "brands-settings": BrandsSettings,
};
