import { randomUUID } from "node:crypto";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: JSON_HEADERS
  });
}

export default async (req) => {
  // Picsart API Platform key. Keep the old Netlify variable as a temporary fallback.
  const apiKey = process.env.PICSART_API_KEY || process.env["Chave da API do PicsArt"];
  let paymentStore = null;
  let currentIntentId = null;

  if (!apiKey) {
    return json({
      error: "PICSART_API_KEY não está configurada no Netlify."
    }, 500);
  }

  // CONSULTAR STATUS DO VÍDEO
  if (req.method === "GET") {
    const taskId = new URL(req.url).searchParams.get("taskId");

    if (!taskId) {
      return json({ error: "ID da geração não informado." }, 400);
    }
    const blobs = (await import("@netlify/blobs")).getStore("gta-payments");
    const intentId = await blobs.get(`task:${taskId}`, { type: "text" });
    const paymentRecord = intentId ? await blobs.get(intentId, { type: "json" }) : null;

    try {
      const response = await fetch(
        `https://api.picsart.com/workflows/v1/models/${taskId}/result`,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`
          }
        }
      );

      
      const payload = await response.json();

      if (!response.ok) {
        return json({
          error: payload?.error?.message || "Erro ao consultar geração.",
          details: payload
        }, 502);
      }

      const result = payload?.response;

      if (result?.status === "COMPLETED") {
        const videoUrl =
          result?.result?.url ||
          result?.result?.items?.[0]?.url;

        if (!videoUrl) {
          return json({
            error: "A geração terminou, mas não encontramos o vídeo."
          }, 502);
        }

        if (intentId && paymentRecord) {
          const successfulRetryCount = Number(paymentRecord.qualityRetryCount || 0) + (paymentRecord.retryInProgress ? 1 : 0);
          await blobs.set(intentId, JSON.stringify({
            ...paymentRecord,
            generationStatus: "completed",
            videoUrl,
            completedAt: new Date().toISOString(),
            qualityRetryCount: successfulRetryCount,
            retryInProgress: false
          }));
        }
        return json({
          status: "completed",
          videoUrl
        });
      }

      if (result?.status === "FAILED") {
        if (intentId && paymentRecord) {
          await blobs.set(intentId, JSON.stringify({
            ...paymentRecord,
            generationStatus: "failed",
            generationError: result?.error || "Generation failed",
            retryInProgress: false
          }));
        }
        return json({
          status: "failed",
          error: result?.error || "A geração do vídeo falhou."
        });
      }

      return json({
        status: "processing",
        taskId
      });

    } catch (error) {
      return json({
        error: error.message || "Erro ao consultar o vídeo."
      }, 500);
    }
  }

  // INICIAR GERAÇÃO
  if (req.method !== "POST") {
    return json({ error: "Método não permitido." }, 405);
  }

  try {
    const form = await req.formData();
    const intentId = String(form.get("intentId") || "");
    currentIntentId = intentId;
    if (!/^[a-zA-Z0-9_-]{20,80}$/.test(intentId)) return json({ error: "Identificador de compra inválido." }, 400);
    paymentStore = (await import("@netlify/blobs")).getStore("gta-payments");
    const payment = await paymentStore.get(intentId, { type: "json" });
    if (!payment?.paid) return json({ error: "Pagamento ainda não confirmado. Aguarde a confirmação da Kiwify." }, 402);

    const isQualityRetry = String(form.get("qualityRetry") || "") === "1";
    const qualityRetryCount = Number(payment.qualityRetryCount || 0);

    if (payment.generationStatus === "starting") {
      return json({ error: "A geração já está sendo iniciada. Aguarde alguns instantes." }, 409);
    }

    if (payment.generationStatus === "processing" && payment.taskId) {
      return json({
        status: "processing",
        taskId: payment.taskId,
        message: "Esta compra já está gerando o vídeo."
      });
    }

    if (payment.generationStatus === "completed" && payment.videoUrl && !isQualityRetry) {
      return json({
        status: "completed",
        videoUrl: payment.videoUrl,
        message: "Esta compra já possui um trailer concluído."
      });
    }

    if (isQualityRetry && qualityRetryCount >= 1) {
      return json({
        error: "A tentativa adicional de qualidade desta compra já foi utilizada."
      }, 409);
    }

    if (isQualityRetry && !["completed", "failed"].includes(payment.generationStatus)) {
      return json({
        error: "A nova tentativa só pode começar depois que a geração anterior terminar."
      }, 409);
    }
    const photo = form.get("photo");
    const answersRaw = form.get("answers") || "{}";

    if (!photo || typeof photo === "string") {
      return json({
        error: "Envie uma foto válida."
      }, 400);
    }

    if (photo.size > 10 * 1024 * 1024) {
      return json({
        error: "A foto deve ter no máximo 10 MB."
      }, 413);
    }

    // Reserve the paid order. A quality retry is limited to one additional successful render.
    const startingRecord = {
      ...payment,
      generationStatus: "starting",
      generationStartedAt: new Date().toISOString(),
      taskId: null,
      videoUrl: null,
      generationError: null,
      retryInProgress: isQualityRetry
    };
    await paymentStore.set(intentId, JSON.stringify(startingRecord));
    const markFailed = async (reason) => {
      const record = await paymentStore.get(intentId, { type: "json" });
      await paymentStore.set(intentId, JSON.stringify({
        ...record,
        generationStatus: "failed",
        generationError: reason,
        retryInProgress: false
      }));
    };
    let answers = {};

    try {
      answers = JSON.parse(answersRaw);
    } catch {
      answers = {};
    }

    const choices = Object.values(answers)
      .filter(value => typeof value === "string")
      .join(", ");

    // PROMPT CINEMATOGRÁFICO PERSONALIZADO — baseado nas respostas do quiz
    const answerText = Object.values(answers)
      .filter(value => typeof value === "string")
      .join(" | ");

    const lifestyle = answerText.includes("Luxuoso")
      ? "Upscale VIP atmosphere, refined luxury details and a premium high-status mood."
      : answerText.includes("Criminoso")
      ? "Mysterious underground street attitude, dramatic urban mood, no violence or action sequence."
      : answerText.includes("Racer")
      ? "Street-racing visual aesthetic, performance-inspired details, no driving or racing sequence."
      : answerText.includes("Empresário")
      ? "Confident entrepreneur presence, polished contemporary luxury and understated success."
      : "Distinctive Vice City attitude with a confident cinematic presence.";

    const personality = answerText.includes("Estratégico")
      ? "Calm, observant and measured presence, with a subtle controlled expression."
      : answerText.includes("Impulsivo")
      ? "Bold expressive presence, conveyed through facial expression rather than large body movements."
      : answerText.includes("Carismático")
      ? "Magnetic presence, natural confident smile and warm eye contact."
      : answerText.includes("Dominante")
      ? "Commanding presence, strong posture and steady eye contact."
      : "Confident protagonist with natural, expressive behavior.";

    const visual = answerText.includes("Casual tropical")
      ? "Tropical streetwear, relaxed summer clothing and Miami-inspired styling."
      : answerText.includes("Luxo e elegância")
      ? "Tailored elegant styling, sophisticated details and premium accessories."
      : answerText.includes("Streetwear")
      ? "Urban streetwear, oversized silhouette, sneakers and modern street styling."
      : answerText.includes("Ostentação")
      ? "Bold premium fashion details and elegant gold accessories."
      : "Wardrobe styling that complements the reference image.";

    const territory = answerText.includes("Praia")
      ? "One tropical waterfront location at sunset, with palm trees, ocean horizon and a refined beach-club atmosphere."
      : answerText.includes("Downtown")
      ? "One modern downtown street at blue hour, with art-deco architecture, neon signs and palm trees."
      : answerText.includes("Ruas e avenidas")
      ? "One neon-lit Vice City avenue at blue hour, with palm trees, wet pavement and art-deco buildings."
      : "One neon-lit Vice City street at blue hour, with palm trees, art-deco architecture and tropical nightlife.";

    const vehicle = answerText.includes("Moto")
      ? "One premium motorcycle parked beside the protagonist as a stationary visual element."
      : answerText.includes("Jet ski")
      ? "One luxury jet ski floating still beside a tropical dock, as a stationary visual element."
      : answerText.includes("Helicóptero")
      ? "One luxury helicopter parked and stationary in the background."
      : answerText.includes("Carro esportivo")
      ? "One premium sports car parked beside the protagonist, with soft headlights, never driving."
      : "One premium vehicle parked in the same scene as a stationary visual element.";

    const prompt = `Create a premium 15-second vertical character reveal inspired by the neon Vice City world of a modern open-world crime game.

IDENTITY — The person in the reference image is the ONLY protagonist. Preserve that same person's recognizable face, facial proportions, eyes, nose, lips, skin tone, hairstyle and body proportions in every frame. Keep the same outfit and accessories throughout the entire clip. Do not replace the person, beautify into a different face, create a duplicate, or show a second version of the protagonist.

ONE SCENE ONLY — Use one coherent location for the whole video: ${territory} The selected lifestyle is ${lifestyle} The selected personality is ${personality} The visual direction is ${visual} Include this vehicle as a stationary visual element in the same scene: ${vehicle} Keep the location, time of day, lighting, wardrobe and vehicle consistent from beginning to end.

ACTION AND CAMERA — This is ONE SINGLE CONTINUOUS TAKE with no cuts. Begin with the protagonist clearly visible in a medium shot, face readable and matching the reference. The camera makes one slow, smooth dolly backward with a gentle cinematic arc, gradually revealing the same Vice City surroundings and the stationary vehicle. The protagonist makes only subtle natural movements: breathing, a small confident head turn toward camera, slight hair and clothing movement in a soft breeze. End on a strong medium hero composition with the same person still clearly recognizable. Keep the protagonist on screen throughout; do not open on an empty city establishing shot.

STRICT CONTINUITY — No scene changes, no location changes, no day-to-night transition, no montage, no jump cuts, no transitions, no split screen, no collage, no still-photo slideshow, no frozen sections, no sudden zooms, no camera whip, no duplicated people, no face morphing, no body morphing, no extra limbs or fingers, no changing clothes, no changing hairstyle, no changing car, and no new characters. Smooth realistic motion only.

VISUAL STYLE — High-end cinematic open-world video game realism, neon tropical Vice City atmosphere, palm trees, art-deco architecture, elegant pink and cyan lighting, controlled dramatic shadows, polished color grading, believable physical movement, clean detailed image. Vertical 9:16. No text, logos or watermark.`.trim();

    // Hospedar temporariamente a foto no próprio Netlify.
    // A API Platform do Picsart recebe startFrame como URL pública acessível;
    // este fluxo não usa o upload legado da Creative API.
    const contentType = String(photo.type || "image/jpeg").toLowerCase();
    const allowedImageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
    if (!allowedImageTypes.has(contentType)) {
      await markFailed("Unsupported image type: " + contentType);
      return json({
        error: "Formato de foto não suportado. Envie JPG, PNG ou WEBP.",
        contentType
      }, 415);
    }

    const photoToken = randomUUID().replace(/-/g, "");
    const photoStore = (await import("@netlify/blobs")).getStore("gta-photo-references");
    const photoExpiresAt = Date.now() + 6 * 60 * 60 * 1000;
    await photoStore.set("photo:" + photoToken, photo, {
      metadata: {
        contentType,
        expiresAt: photoExpiresAt
      }
    });

    const imageUrl = new URL(
      "/.netlify/functions/photo-reference?token=" + encodeURIComponent(photoToken),
      new URL(req.url).origin
    ).toString();

    // 2. SUBMETER GERAÇÃO DO VÍDEO
    const generationResponse = await fetch(
      "https://api.picsart.com/workflows/v1/models/submit",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          params: {
            model: "minimax-h3-max-turbo",
            params: {
              prompt,
              startFrame: imageUrl,
              duration: 15,
              resolution: "768p",
              aspectRatio: "9:16",
              promptExpansionMode: "disabled",
              enableSafetyChecker: true
            }
          }
        })
      }
    );

    const generationText = await generationResponse.text();

    let generationPayload;
    try {
      generationPayload = generationText ? JSON.parse(generationText) : {};
    } catch {
      generationPayload = {};
    }

    // Return only a short provider error message and HTTP status; never expose credentials or the photo URL.
    const generationProviderMessage =
      generationPayload?.error?.message ||
      generationPayload?.error_description ||
      generationPayload?.message ||
      generationPayload?.detail ||
      generationPayload?.errors?.[0]?.message ||
      generationPayload?.response?.error?.message ||
      (!Object.keys(generationPayload).length && generationText ? generationText.slice(0, 300) : null);

    if (!generationResponse.ok) {
      const diagnostic = {
        status: generationResponse.status,
        statusText: generationResponse.statusText,
        providerMessage: typeof generationProviderMessage === "string"
          ? generationProviderMessage.slice(0, 300)
          : null
      };
      console.error("[PICSART GENERATION] Request rejected", diagnostic);
      await markFailed("Generation request rejected (HTTP " + generationResponse.status + ")");
      return json({
        error: "O Picsart recusou a solicitação de geração.",
        httpStatus: generationResponse.status,
        providerMessage: diagnostic.providerMessage || "O Picsart não informou o motivo. Consulte os logs da função na Netlify."
      }, 502);
    }

    if (!generationText || !Object.keys(generationPayload).length) {
      console.error("[PICSART GENERATION] Empty or invalid response", {
        status: generationResponse.status,
        statusText: generationResponse.statusText
      });
      await markFailed("Invalid generation response");
      return json({
        error: "O Picsart retornou uma resposta inválida ao iniciar a geração.",
        httpStatus: generationResponse.status
      }, 502);
    }

    const taskId =
      generationPayload?.response?.id ||
      generationPayload?.id ||
      generationPayload?.task_id;

    if (!taskId) {
      const message =
        generationPayload?.error?.message ||
        generationPayload?.message ||
        generationPayload?.detail ||
        "A resposta não trouxe o identificador da tarefa.";
      console.error("[PICSART GENERATION] Task ID missing", {
        status: generationResponse.status,
        providerMessage: typeof message === "string" ? message.slice(0, 300) : null
      });
      await markFailed("Task id missing");
      return json({
        error: "O Picsart não retornou o identificador da geração.",
        httpStatus: generationResponse.status,
        providerMessage: typeof message === "string" ? message.slice(0, 300) : null
      }, 502);
    }

    // Persist task mapping so the success page can resume polling after refresh.
    await paymentStore.set(`task:${taskId}`, currentIntentId);
    const latestPayment = await paymentStore.get(currentIntentId, { type: "json" });
    await paymentStore.set(currentIntentId, JSON.stringify({
      ...latestPayment,
      generationStatus: "processing",
      taskId,
      generationStarted: true,
      retryInProgress: isQualityRetry
    }));
    return json({
      status: "processing",
      taskId,
      message: "Seu vídeo está sendo criado."
    });

  } catch (error) {
    if (paymentStore && currentIntentId) {
      try {
        const record = await paymentStore.get(currentIntentId, { type: "json" });
        if (record?.paid && record.generationStatus === "starting") {
          await paymentStore.set(currentIntentId, JSON.stringify({
            ...record,
            generationStatus: "failed",
            generationError: error.message || "Unexpected generation error",
            retryInProgress: false
          }));
        }
      } catch {}
    }
    return json({
      error: error.message || "Erro inesperado na geração."
    }, 500);
  }
};
