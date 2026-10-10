import { HttpError } from "../../lib/http-error.js";

type ViaCepResponse = {
  cep?: string;
  logradouro?: string;
  complemento?: string;
  bairro?: string;
  localidade?: string;
  uf?: string;
  erro?: boolean;
};

/* MESA4_CEP_FALLBACK_V31
 * Consulta ViaCEP e, em caso de falha ou ausência de resultado, BrasilAPI.
 * O contrato JSON da rota /address/cep/:cep permanece inalterado.
 */
type BrasilApiCepResponse = {
  cep?: string;
  street?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
};

export async function lookupAddressByCep(rawCep: string) {
  const postalCode = rawCep.replace(/\D/g, "");

  if (!/^\d{8}$/.test(postalCode)) {
    throw new HttpError(422, "CEP inválido", "INVALID_POSTAL_CODE");
  }

  const formattedPostalCode = `${postalCode.slice(0, 5)}-${postalCode.slice(5)}`;
  let viaCepConfirmedNotFound = false;

  for (const provider of ["viacep", "brasilapi"] as const) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    const url = provider === "viacep"
      ? `https://viacep.com.br/ws/${postalCode}/json/`
      : `https://brasilapi.com.br/api/cep/v1/${postalCode}`;

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });

      if (!response.ok) {
        console.warn(`[CEP V31] ${provider}: HTTP ${response.status}`);
        continue;
      }

      if (provider === "viacep") {
        const data = (await response.json()) as ViaCepResponse;
        if (data?.erro === true) {
          viaCepConfirmedNotFound = true;
          continue;
        }
        if (
          !data ||
          typeof data.localidade !== "string" ||
          !data.localidade.trim() ||
          typeof data.uf !== "string" ||
          !/^[A-Z]{2}$/.test(data.uf.toUpperCase()) ||
          (typeof data.cep === "string" && data.cep.replace(/\D/g, "") !== postalCode)
        ) {
          console.warn("[CEP V31] viacep: resposta incompleta");
          continue;
        }
        return {
          postalCode,
          formattedPostalCode,
          street: data.logradouro ?? "",
          complement: data.complemento ?? "",
          neighborhood: data.bairro ?? "",
          city: data.localidade,
          state: data.uf.toUpperCase(),
        };
      }

      const data = (await response.json()) as BrasilApiCepResponse;
      if (
        !data ||
        typeof data.city !== "string" ||
        !data.city.trim() ||
        typeof data.state !== "string" ||
        !/^[A-Z]{2}$/.test(data.state.toUpperCase()) ||
        (typeof data.cep === "string" && data.cep.replace(/\D/g, "") !== postalCode)
      ) {
        console.warn("[CEP V31] brasilapi: resposta incompleta");
        continue;
      }
      return {
        postalCode,
        formattedPostalCode,
        street: data.street ?? "",
        complement: "",
        neighborhood: data.neighborhood ?? "",
        city: data.city,
        state: data.state.toUpperCase(),
      };
    } catch (error) {
      const kind = error instanceof Error ? error.name : "UnknownError";
      const cause = error instanceof Error ? (error as Error & { cause?: { code?: string } }).cause?.code : undefined;
      console.warn(`[CEP V31] ${provider}: falha de consulta (${kind}${cause ? `/${cause}` : ""})`);
    } finally {
      clearTimeout(timeout);
    }
  }

  if (viaCepConfirmedNotFound) {
    throw new HttpError(404, "CEP não encontrado", "POSTAL_CODE_NOT_FOUND");
  }
  throw new HttpError(502, "Não foi possível consultar o CEP agora", "POSTAL_CODE_PROVIDER_ERROR");
}
