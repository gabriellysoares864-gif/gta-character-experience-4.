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



async function deletePhotoReference(photoToken) {
  if (!photoToken) return;
  try {
    const photoStore = (await import("@netlify/blobs")).getStore("gta-photo-references");
    await photoStore.delete("photo:" + photoToken);
  } catch {}
}

async function submitPicsartModel(apiKey, model, params) {
  const response = await fetch("https://api.picsart.com/workflows/v1/models/submit", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ params: { model, params } })
  });

  const raw = await response.text();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ||
      payload?.message ||
      payload?.detail ||
      payload?.response?.error?.message ||
      "O provedor não informou o motivo.";
    const error = new Error("Picsart HTTP " + response.status + ": " + String(message).slice(0, 250));
    error.httpStatus = response.status;
    throw error;
  }

  const taskId =
    payload?.response?.id ||
    payload?.id ||
    payload?.task_id;

  if (!taskId) {
    throw new Error("O Picsart não retornou o identificador da tarefa.");
  }

  return taskId;
}

async function getPicsartModelResult(apiKey, taskId) {
  const response = await fetch(
    "https://api.picsart.com/workflows/v1/models/" + encodeURIComponent(taskId) + "/result",
    { headers: { Authorization: "Bearer " + apiKey } }
  );

  const raw = await response.text();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ||
      payload?.message ||
      payload?.detail ||
      "Não foi possível consultar a tarefa.";
    const error = new Error("Picsart HTTP " + response.status + ": " + String(message).slice(0, 250));
    error.httpStatus = response.status;
    throw error;
  }

  return payload?.response || {};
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


  // CONSULTAR STATUS DA TRANSFORMAÇÃO 3D E DO VÍDEO
  if (req.method === "GET") {
    const taskId = new URL(req.url).searchParams.get("taskId");
    if (!taskId) return json({ error: "ID da geração não informado." }, 400);

    const blobs = (await import("@netlify/blobs")).getStore("gta-payments");
    const intentId = await blobs.get("task:" + taskId, { type: "text" });
    const paymentRecord = intentId ? await blobs.get(intentId, { type: "json" }) : null;

    if (!intentId || !paymentRecord?.paid) {
      return json({ error: "Não encontramos uma compra aprovada para esta geração." }, 404);
    }

    if (paymentRecord.generationStatus === "failed") {
      return json({
        status: "failed",
        error: paymentRecord.generationError || "A geração falhou."
      });
    }

    // Registros antigos não possuem generationStage: nesses casos o taskId já é o vídeo.
    const stage = paymentRecord.generationStage || "video";

    if (stage === "video_starting") {
      const age = Date.now() - Number(paymentRecord.videoSubmitStartedAt || 0);
      if (age > 120000) {
        const latest = await blobs.get(intentId, { type: "json" });
        await blobs.set(intentId, JSON.stringify({
          ...latest,
          generationStatus: "failed",
          generationError: "Não foi possível confirmar o início da etapa de vídeo. Use a tentativa adicional disponível ou contate o suporte.",
          retryInProgress: false
        }));
        return json({ status: "failed", error: "Não foi possível iniciar a etapa de vídeo." });
      }
      return json({ status: "processing", taskId, stage: "video_starting" });
    }

    const isCharacterStage = stage === "character";
    const modelTaskId = isCharacterStage
      ? (paymentRecord.characterTaskId || taskId)
      : (paymentRecord.videoTaskId || taskId);

    try {
      const result = await getPicsartModelResult(apiKey, modelTaskId);
      const providerStatus = String(result?.status || "").toUpperCase();

      if (providerStatus === "FAILED" || providerStatus === "CANCELED") {
        const reason = result?.error?.message || result?.error || "A geração foi recusada pelo provedor.";
        await blobs.set(intentId, JSON.stringify({
          ...paymentRecord,
          generationStatus: "failed",
          generationError: String(reason).slice(0, 400),
          retryInProgress: false
        }));
        if (isCharacterStage) await deletePhotoReference(paymentRecord.photoToken);
        return json({ status: "failed", error: "A geração não foi concluída. " + String(reason).slice(0, 220) });
      }

      if (providerStatus !== "COMPLETED") {
        return json({ status: "processing", taskId, stage });
      }

      if (isCharacterStage) {
        const characterImageUrl =
          result?.result?.url ||
          result?.result?.items?.[0]?.url ||
          result?.result?.images?.[0]?.url;

        if (!characterImageUrl) {
          await blobs.set(intentId, JSON.stringify({
            ...paymentRecord,
            generationStatus: "failed",
            generationError: "A transformação 3D terminou sem retornar a imagem do personagem.",
            retryInProgress: false
          }));
          await deletePhotoReference(paymentRecord.photoToken);
          return json({ status: "failed", error: "A transformação 3D terminou sem retornar a imagem." });
        }

        const latest = await blobs.get(intentId, { type: "json" });
        await blobs.set(intentId, JSON.stringify({
          ...latest,
          generationStatus: "processing",
          generationStage: "video_starting",
          characterImageUrl,
          characterCompletedAt: new Date().toISOString(),
          videoSubmitStartedAt: Date.now()
        }));

        // A foto original não é mais necessária depois que o personagem 3D foi criado.
        await deletePhotoReference(latest?.photoToken);

        const videoPrompt = latest?.videoPrompt;
        if (!videoPrompt) {
          const failed = await blobs.get(intentId, { type: "json" });
          await blobs.set(intentId, JSON.stringify({
            ...failed,
            generationStatus: "failed",
            generationError: "O prompt da etapa de vídeo não foi encontrado.",
            retryInProgress: false
          }));
          return json({ status: "failed", error: "Não encontramos as instruções para montar o vídeo." });
        }

        try {
          const videoTaskId = await submitPicsartModel(apiKey, "minimax-h3-max-turbo", {
            prompt: videoPrompt,
            startFrame: characterImageUrl,
            duration: 15,
            resolution: "768p",
            promptExpansionMode: "disabled",
            enableSafetyChecker: true
          });

          const afterSubmit = await blobs.get(intentId, { type: "json" });
          const retryCount = Number(afterSubmit?.qualityRetryCount || 0);
          await blobs.set(intentId, JSON.stringify({
            ...afterSubmit,
            generationStatus: "processing",
            generationStage: "video",
            videoTaskId,
            videoStartedAt: new Date().toISOString(),
            qualityRetryCount: retryCount + (afterSubmit?.retryInProgress ? 1 : 0),
            retryInProgress: false
          }));

          return json({ status: "processing", taskId, stage: "video" });
        } catch (error) {
          const failed = await blobs.get(intentId, { type: "json" });
          await blobs.set(intentId, JSON.stringify({
            ...failed,
            generationStatus: "failed",
            generationError: error.message || "Não foi possível iniciar a geração do vídeo.",
            retryInProgress: false
          }));
          return json({
            status: "failed",
            error: "A personagem 3D ficou pronta, mas não foi possível iniciar o vídeo. " + String(error.message || "").slice(0, 180)
          });
        }
      }

      // Etapa de vídeo (inclui tarefas antigas criadas antes da integração em duas fases).
      const videoUrl =
        result?.result?.url ||
        result?.result?.items?.[0]?.url;

      if (!videoUrl) {
        await blobs.set(intentId, JSON.stringify({
          ...paymentRecord,
          generationStatus: "failed",
          generationError: "A geração terminou, mas o vídeo não foi encontrado.",
          retryInProgress: false
        }));
        return json({ status: "failed", error: "A geração terminou, mas não encontramos o vídeo." });
      }

      await blobs.set(intentId, JSON.stringify({
        ...paymentRecord,
        generationStatus: "completed",
        videoUrl,
        completedAt: new Date().toISOString(),
        retryInProgress: false
      }));

      return json({ status: "completed", videoUrl });
    } catch (error) {
      console.error("[PICSART POLLING] Temporary result lookup error", {
        taskId,
        stage,
        message: error?.message || "Unknown error"
      });
      // Falhas transitórias de consulta não encerram uma geração que pode continuar ativa.
      return json({ status: "processing", taskId, stage });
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

    if (qualityRetryCount >= 1 && (isQualityRetry || payment.generationStatus === "failed")) {
      return json({
        error: "A única tentativa adicional desta compra já foi utilizada."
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
      generationStage: "character_starting",
      generationStartedAt: new Date().toISOString(),
      taskId: null,
      characterTaskId: null,
      characterImageUrl: null,
      videoTaskId: null,
      videoPrompt: null,
      photoToken: null,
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
      await deletePhotoReference(record?.photoToken);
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


    // PROMPTS PADRÃO: primeiro cria o personagem 3D com o veículo; depois anima essa imagem.
    const characterPrompt = [
      "Transform the person in the source photo into the same person as a premium stylized-realistic 3D playable character for an original neon tropical open-world video game.",
      "The result must clearly look like a high-end 3D game character, not a photograph, anime, cartoon or toy.",
      "Preserve the person's recognizable identity exactly: face shape, facial proportions, eyes, eyebrows, nose, lips, skin tone, age appearance, hairstyle, hair color and distinctive features.",
      "Keep the person's clothing and accessories recognizable while applying the selected styling: " + visual,
      "Create a clean vertical 9:16 medium-full hero composition with natural anatomy, hands and proportions. Keep the character large and clearly visible, slightly offset so the selected vehicle also fits in frame.",
      "Use one coherent location for the whole composition: " + territory,
      "Place the selected vehicle prominently beside the character, with its full recognizable silhouette visible and not cropped: " + vehicle,
      "The selected lifestyle is " + lifestyle,
      "The character's personality should be conveyed subtly through posture and expression: " + personality,
      "Use art-deco architecture, palm trees, subtle magenta and cyan neon reflections, cinematic blue-hour lighting and polished AAA game-engine materials.",
      "Keep the face sharp and identity unmistakable. One protagonist only. No text, logos, watermark, extra people, duplicated body parts, distorted hands, changed face or exaggerated cartoon proportions."
    ].join(String.fromCharCode(10) + String.fromCharCode(10));

    const videoPrompt = [
      "Create a premium 15-second vertical in-engine open-world video game character trailer inspired by the cinematic visual language of GTA 6 / Vice City.",
      "Use the exact 3D game character and the same selected vehicle from the reference image as the only protagonist and vehicle. Preserve the same stylized-realistic 3D face, facial proportions, eyes, eyebrows, lips, skin tone, hairstyle, hair color, outfit and accessories in every frame. Never turn the character into a photorealistic real person.",
      "SCENE: One continuous scene in the same neon tropical Vice City-inspired location shown in the reference image. The environment is " + territory + " The selected lifestyle is " + lifestyle + " The selected visual direction is " + visual + " The character's attitude is " + personality,
      "VEHICLE: Keep the selected vehicle prominently beside the protagonist, fully recognizable, with the same color, shape and details as the reference: " + vehicle + " It remains stationary throughout the clip.",
      "ACTION AND CAMERA: One single continuous cinematic take, no cuts. Start with a medium-full hero composition showing both the character and the entire recognizable vehicle together. Use a slow smooth dolly-in with a subtle lateral camera arc, keeping the character's face and vehicle readable. The protagonist makes only subtle natural movements: breathing, a small confident head turn toward camera, a slight relaxed smile, and gentle hair and fabric movement. Soft neon reflections move across the vehicle while its position stays fixed. End with a polished hero composition of the same 3D character beside the same vehicle.",
      "STRICT CONTINUITY: same person, same 3D face, same hair, same outfit, same accessories, same vehicle, same vehicle position, same street and same lighting throughout. No scene changes, cuts, montage, morphing, duplicated characters, face or body changes, extra limbs or fingers, changing clothes, changing vehicle, driving or vehicle motion, sudden movements, text, logos or watermark.",
      "High-end AAA open-world game cutscene, believable 3D game-engine materials, refined cinematic lighting, vertical 9:16."
    ].join(String.fromCharCode(10) + String.fromCharCode(10));

    const characterNegativePrompt = "photograph, live-action human, anime, cartoon, toy, different person, changed face, face swap, duplicate person, extra people, extra limbs, deformed hands, distorted vehicle, text, logo, watermark";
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

    const beforeCharacterSubmit = await paymentStore.get(intentId, { type: "json" });
    await paymentStore.set(intentId, JSON.stringify({
      ...beforeCharacterSubmit,
      photoToken
    }));


    // 2. CRIAR PRIMEIRO O PERSONAGEM 3D A PARTIR DA FOTO DO CLIENTE.
    let characterTaskId;
    try {
      characterTaskId = await submitPicsartModel(apiKey, "picsart-qwen-image-edit", {
        imageUrls: [imageUrl],
        prompt: characterPrompt,
        negativePrompt: characterNegativePrompt
      });
    } catch (error) {
      await markFailed(error.message || "Não foi possível criar o personagem 3D.");
      return json({
        error: "Não foi possível transformar sua foto em personagem 3D.",
        httpStatus: error.httpStatus || 502,
        providerMessage: String(error.message || "").slice(0, 300)
      }, 502);
    }

    // O mesmo identificador acompanha todo o fluxo; o backend alterna internamente
    // da tarefa de imagem para a tarefa de vídeo sem exigir nova navegação do cliente.
    await paymentStore.set("task:" + characterTaskId, currentIntentId);
    const latestPayment = await paymentStore.get(currentIntentId, { type: "json" });
    await paymentStore.set(currentIntentId, JSON.stringify({
      ...latestPayment,
      generationStatus: "processing",
      generationStage: "character",
      taskId: characterTaskId,
      characterTaskId,
      videoTaskId: null,
      videoPrompt,
      photoToken,
      qualityRetryCount
    }));

    return json({
      status: "processing",
      taskId: characterTaskId,
      stage: "character",
      message: "Estamos transformando sua foto em personagem 3D. Depois, vamos animá-lo em um trailer de 15 segundos."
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
          await deletePhotoReference(record?.photoToken);
        }
      } catch {}
    }
    return json({
      error: error.message || "Erro inesperado na geração."
    }, 500);
  }
};
