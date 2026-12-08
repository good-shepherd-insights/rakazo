import type { Me, ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { providerDisplayName } from "@rakazo/contracts/model-backups";
import { sanitizeModelConnectionError } from "@rakazo/core/model-connection-error";
import { connectionFormModelId, modelConnectRequest } from "@rakazo/core/model-connection-form";
import { isFirstModelConnection } from "@rakazo/core/model-role-settings";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { connectableByKey, connectionNames } from "./providers.ts";

type Form = Result<"modelConnection">;

/** A connect checks the key with the provider, which can take a while. */
const CONNECT_TIMEOUT_MS = 60_000;
const SCOPE = "account" as const;

const NO_FORM: Form = {
  loaded: false,
  error: "",
  title: "",
  providerKey: "",
  credentialId: "",
  hasKey: false,
  serverNote: "",
  modelId: "",
  models: [],
};

type Setup = {
  me: Me;
  catalog: ModelCatalogEntry[];
  credentials: ModelCredential[];
  credential: ModelCredential | undefined;
  provider: string;
};

/** The provider a form connects: a saved connection's, else the one its route names. */
async function setup(store: Store, key: string, credentialId: string): Promise<Setup> {
  const [me, catalog, credentials] = await Promise.all([
    rpc(store, "me", {}),
    rpc(store, "models/list", undefined),
    rpc(store, "models/credentials", undefined),
  ]);
  const credential = credentialId
    ? credentials.find((entry) => entry.id === credentialId)
    : undefined;
  if (credentialId && !credential) throw new Refusal("This connection is gone.");
  const connectable = credential ? undefined : connectableByKey(catalog, key);
  if (!credential && !connectable) throw new Refusal("This provider is no longer offered.");
  return {
    me,
    catalog,
    credentials,
    credential,
    provider: credential?.provider ?? connectable?.provider ?? "",
  };
}

function formState({ me, catalog, credential, provider }: Setup, modelId = "") {
  const id = modelId || connectionFormModelId({ catalog, provider, credential, defaults: me });
  const models = catalog.filter((entry) => entry.provider === provider);
  const selected = models.find((entry) => entry.id === id) ?? models[0];
  return { modelId: id, models, selected };
}

export const connectionSources: Pick<Sources, "modelConnection" | "connectModel"> = {
  modelConnection: async ([key, credentialId], store) => {
    if (!key && !credentialId) return NO_FORM;
    let read: Setup;
    try {
      read = await setup(store, key, credentialId);
    } catch (error) {
      rethrowBake(error);
      if (error instanceof Refusal) return { ...NO_FORM, loaded: true, error: error.message };
      throw error;
    }
    const { me, catalog, credential, provider } = read;
    const { modelId, models, selected } = formState(read);
    const providerName = selected?.providerName ?? provider;
    return {
      loaded: true,
      error: "",
      title: credential
        ? connectionNames(catalog, credential).connectionName
        : providerDisplayName(selected ?? { provider }),
      providerKey: key,
      credentialId: credential?.id ?? "",
      hasKey: credential?.hasKey === true,
      serverNote:
        provider === me.hostCredentialProvider
          ? `Uses this server's own ${me.hostCredentialSource ?? ""} credentials to access ${providerName}.`
          : "",
      modelId,
      models: !credential ? models.map((entry) => ({ key: entry.id, title: entry.label })) : [],
    };
  },

  connectModel: async ([key, credentialId, apiKey, modelId], store) => {
    let saved = credentialId;
    const result = await reply(async () => {
      const read = await setup(store, key, credentialId);
      const { me, credentials, credential } = read;
      const { selected } = formState(read, modelId);
      if (!selected) throw new Refusal("This provider is no longer offered.");
      const connect = modelConnectRequest({
        form: { apiKey, modelId },
        selected,
        credentialId: credential?.id ?? null,
        makeDefault: {
          makeDefault: isFirstModelConnection(SCOPE, me.needsModel, credentials.length),
          scope: SCOPE,
        },
      });
      if (connect.status === "incomplete") throw new Refusal("Paste an API key.");
      try {
        saved = (await rpc(store, "models/connect", connect.input, { timeout: CONNECT_TIMEOUT_MS }))
          .id;
      } catch (error) {
        rethrowBake(error);
        if (!(error instanceof ApiError || error instanceof Refusal)) throw error;
        throw new Refusal(sanitizeModelConnectionError(error.message, [apiKey]));
      }
    });
    return { ...result, credentialId: saved };
  },
};
