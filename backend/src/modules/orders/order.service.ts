import { PaymentStatus, type Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { HttpError } from "../../lib/http-error.js";
import { createPublicOrderId, createTrackingToken, hashTrackingToken } from "../../lib/tracking.js";
import {
  createPixPayment,
  getMercadoPagoPayment,
} from "../payments/mercado-pago.service.js";
import { createManualPixPayment } from "../payments/manual-pix.service.js";
import { sendOrderStatusWhatsApp } from "../whatsapp/whatsapp-cloud.service.js";
import { calculateDeliveryQuote } from "../delivery/openroute.service.js";
import { evaluateStoreAvailability } from "../../lib/store-hours.js";
import type { z } from "zod";
import type { createOrderSchema } from "./order.schemas.js";

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

function mapPaymentStatus(status: string): PaymentStatus {
  const values: Record<string, PaymentStatus> = {
    approved: "APPROVED",
    pending: "PENDING",
    in_process: "IN_PROCESS",
    rejected: "REJECTED",
    cancelled: "CANCELED",
    refunded: "REFUNDED",
    charged_back: "REFUNDED",
  };
  return values[status] ?? "PENDING";
}

export async function createOrder(input: CreateOrderInput) {
  /* MESA4_ENFORCE_BUSINESS_HOURS */
  const [settings, hours] = await Promise.all([
    prisma.storeSettings.findUnique({
      where: { singletonKey: "default" },
    }),
    prisma.businessHour.findMany({
      orderBy: [
            { weekday: "asc" },
            { position: "asc" },
          ],
    }),
  ]);

  /* MESA4_STORE_SETTINGS_NULL_GUARD */
  if (!settings) {
    throw new HttpError(
      503,
      "As configurações da loja não foram encontradas",
      "STORE_SETTINGS_NOT_FOUND",
    );
  }

  const availability =
    evaluateStoreAvailability(
      settings,
      hours,
    );

  if (!availability.isOpen) {
    throw new HttpError(
      409,
      availability.reason ===
        "MANUALLY_CLOSED"
        ? "A loja foi fechada manualmente"
        : "A loja está fora do horário de funcionamento",
      "STORE_CLOSED",
    );
  }
  if (input.paymentMethod === "PIX" && !settings.pixEnabled) {
    throw new HttpError(
      409,
      "Pagamento PIX temporariamente indisponível",
      "PIX_DISABLED",
    );
  }

  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, active: true, soldOut: false },
    include: {
      optionGroups: {
        where: { active: true },
        include: { options: { where: { active: true } } },
      },
    },
  });
  const productMap = new Map(products.map((product) => [product.id, product]));

  let subtotalCents = 0;
  const itemCreates: Prisma.OrderItemCreateWithoutOrderInput[] = [];

  for (const requestedItem of input.items) {
    const product = productMap.get(requestedItem.productId);
    if (!product) throw new HttpError(409, "Um produto não está mais disponível", "PRODUCT_UNAVAILABLE");

    const selectedCounts = new Map<string, number>();
    const selectedOptions: Array<{ optionId: string; groupName: string; optionName: string; unitPriceCents: number; quantity: number }> = [];
    let optionsUnitCents = 0;

    for (const selected of requestedItem.options) {
      const group = product.optionGroups.find((candidate) => candidate.options.some((option) => option.id === selected.optionId));
      const option = group?.options.find((candidate) => candidate.id === selected.optionId);
      if (!group || !option) throw new HttpError(409, "Um adicional não está mais disponível", "OPTION_UNAVAILABLE");
      selectedCounts.set(group.id, (selectedCounts.get(group.id) ?? 0) + selected.quantity);
      optionsUnitCents += option.priceCents * selected.quantity;
      selectedOptions.push({
        optionId: option.id,
        groupName: group.name,
        optionName: option.name,
        unitPriceCents: option.priceCents,
        quantity: selected.quantity,
      });
    }

    for (const group of product.optionGroups) {
      const count = selectedCounts.get(group.id) ?? 0;
      const minimum = group.required ? Math.max(1, group.minSelection) : group.minSelection;
      if (count < minimum || count > group.maxSelection) {
        throw new HttpError(422, `Seleção inválida em ${group.name}`, "INVALID_OPTION_SELECTION");
      }
    }

    const unitPriceCents = product.priceCents + optionsUnitCents;
    const lineTotalCents = unitPriceCents * requestedItem.quantity;
    subtotalCents += lineTotalCents;
    itemCreates.push({
      productId: product.id,
      productName: product.name,
      unitPriceCents,
      quantity: requestedItem.quantity,
      notes: requestedItem.notes,
      lineTotalCents,
      options: { create: selectedOptions },
    });
  }

  const deliveryQuote =
    input.fulfillment === "DELIVERY"
      ? await calculateDeliveryQuote(settings, input.address!)
      : undefined;

  const deliveryFeeCents = deliveryQuote?.deliveryFeeCents ?? 0;
  const deliveryZoneName =
    deliveryQuote?.mode === "DISTANCE" && deliveryQuote.distanceKm !== undefined
      ? `Entrega por distância · ${deliveryQuote.distanceKm.toFixed(1)} km`
      : input.fulfillment === "DELIVERY"
        ? "Taxa padrão"
        : undefined;

  if (subtotalCents < settings.minimumOrderCents) throw new HttpError(422, "Pedido abaixo do valor mínimo da loja", "MINIMUM_ORDER");

  const totalCents = subtotalCents + deliveryFeeCents;

  /* MESA4_CASH_CHANGE_VALIDATION_V19 */
  if (
    input.paymentMethod === "CASH" &&
    input.cashChangeForCents !== undefined &&
    input.cashChangeForCents < totalCents
  ) {
    throw new HttpError(
      422,
      "O valor informado para troco deve ser maior ou igual ao total do pedido",
      "INVALID_CASH_CHANGE",
    );
  }
  const publicId = createPublicOrderId();
  const trackingToken = createTrackingToken();
  const isPix = input.paymentMethod === "PIX";
  const paymentMode = isPix
    ? settings.pixPaymentMode ?? "MERCADO_PAGO"
    : null;
  const initialStatus = isPix
    ? "PENDING_PAYMENT"
    : "CONFIRMED";
  const idempotencyKey = isPix
    ? paymentMode === "MANUAL"
      ? `manual-pix-${publicId}`
      : `pix-${publicId}`
    : `${input.paymentMethod.toLowerCase()}-${publicId}`;
  /* MESA4_V33_RECHECK_STORE_BEFORE_CREATE: evita pedidos que ficaram em processamento após a pausa. */
  const latestStore = await prisma.storeSettings.findUnique({
    where: { singletonKey: "default" },
    select: { acceptingOrders: true },
  });
  if (latestStore?.acceptingOrders !== true) {
    throw new HttpError(
      409,
      "A loja foi fechada manualmente antes da finalização do pedido",
      "STORE_CLOSED",
    );
  }
  const order = await prisma.order.create({
    data: {
      publicId,
      trackingTokenHash: hashTrackingToken(trackingToken),
      customerName: input.customerName,
      customerPhone: input.customerPhone.replace(/\D/g, ""),
      /* MESA4_V33_NO_AUTOMATIC_WHATSAPP: retirada a oferta de opt-in no checkout. */
      whatsappOptIn: false,
      whatsappOptInAt: undefined,
      customerEmail:
        input.customerEmail?.toLowerCase() ??
        `pedido.${publicId.toLowerCase()}@mesaiv.online`,
      customerDocument: input.customerDocument?.replace(/\D/g, ""),
      fulfillment: input.fulfillment,
      deliveryZoneId: undefined,
      deliveryZoneName,
      postalCode: input.address?.postalCode,
      street: input.address?.street,
      number: input.address?.number,
      complement: input.address?.complement,
      neighborhood: input.address?.neighborhood,
      city: input.address?.city,
      state: input.address?.state.toUpperCase(),
      reference: input.address?.reference,
      notes: input.notes,
      subtotalCents,
      deliveryFeeCents,
      deliveryDistanceMeters: deliveryQuote?.distanceMeters,
      deliveryDurationSeconds: deliveryQuote?.durationSeconds,
      totalCents,
      items: { create: itemCreates },
      status: initialStatus,
      statusHistory: {
        create: {
          status: initialStatus,
          note: isPix
            ? "Pedido criado"
            : "Pedido confirmado - pagamento na entrega",
        },
      },
      payments: {
        create: {
          provider: !isPix
            ? "PAY_ON_DELIVERY"
            : paymentMode === "MANUAL"
              ? "MANUAL_PIX"
              : "MERCADO_PAGO",
          method: input.paymentMethod,
          cashChangeForCents:
            input.paymentMethod === "CASH"
              ? input.cashChangeForCents
              : undefined,
          amountCents: totalCents,
          idempotencyKey,
          status: "PENDING",
          statusDetail: isPix
            ? undefined
            : `PAY_ON_DELIVERY_${input.paymentMethod}`,
        },
      },
    },
    include: { items: { include: { options: true } }, payments: true },
  });

  if (!isPix) {
    await sendOrderStatusWhatsApp(order.id, {
      source: "AUTO",
    }).catch((error) => {
      console.error(
        "WhatsApp automatic notification failed",
        {
          orderId: order.id,
          error,
        },
      );
    });

    return getOrderForCustomer(
      publicId,
      trackingToken,
    );
  }

  try {
    if (paymentMode === "MANUAL") {
      if (
        !settings.manualPixKeyType ||
        !settings.manualPixKey ||
        !settings.manualPixReceiverName ||
        !settings.manualPixReceiverCity
      ) {
        throw new HttpError(
          409,
          "O Pix manual ainda não foi configurado no painel",
          "MANUAL_PIX_NOT_CONFIGURED",
        );
      }

      const manualPayment =
        await createManualPixPayment({
          keyType: settings.manualPixKeyType,
          key: settings.manualPixKey,
          receiverName:
            settings.manualPixReceiverName,
          receiverCity:
            settings.manualPixReceiverCity,
          amountCents: totalCents,
          txid: publicId,
        });

      await prisma.payment.update({
        where: { idempotencyKey },
        data: {
          provider: manualPayment.provider,
          providerPaymentId:
            manualPayment.txid,
          qrCode: manualPayment.qrCode,
          qrCodeBase64:
            manualPayment.qrCodeBase64,
          statusDetail:
            "AWAITING_MANUAL_CONFIRMATION",
          rawResponse: {
            txid: manualPayment.txid,
            mode: "STATIC_PIX",
          } as Prisma.InputJsonValue,
        },
      });
    } else {
      const mpPayment = await createPixPayment({
        amountCents: totalCents,
        description:
          `Pedido ${publicId} - Mesa IV Burgers`,
        email:
          input.customerEmail ??
          `pedido.${publicId.toLowerCase()}@mesaiv.online`,
        firstName:
          input.customerName.split(" ")[0] ??
          input.customerName,
        externalReference: publicId,
        idempotencyKey,
      });

      const transactionData =
        mpPayment.point_of_interaction
          ?.transaction_data;
      const paymentStatus =
        mapPaymentStatus(mpPayment.status);

      await prisma.payment.update({
        where: { idempotencyKey },
        data: {
          providerPaymentId: String(mpPayment.id),
          status: paymentStatus,
          statusDetail: mpPayment.status_detail,
          qrCode: transactionData?.qr_code,
          qrCodeBase64:
            transactionData?.qr_code_base64,
          ticketUrl: transactionData?.ticket_url,
          expiresAt: mpPayment.date_of_expiration
            ? new Date(
                mpPayment.date_of_expiration,
              )
            : undefined,
          rawResponse:
            mpPayment as unknown as Prisma.InputJsonValue,
        },
      });

      if (paymentStatus === "APPROVED") {
        await prisma.order.update({
          where: { id: order.id },
          data: {
            status: "PAID",
            paidAt: new Date(),
            statusHistory: {
              create: {
                status: "PAID",
                note: "Pagamento PIX aprovado",
              },
            },
          },
        });

        await sendOrderStatusWhatsApp(order.id, {
          source: "AUTO",
        }).catch((error) => {
          console.error(
            "WhatsApp automatic notification failed",
            {
              orderId: order.id,
              error,
            },
          );
        });
      }
    }
  } catch (error) {
    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: "CANCELED",
        canceledAt: new Date(),
        statusHistory: {
          create: {
            status: "CANCELED",
            note: "Falha ao gerar pagamento",
          },
        },
      },
    });

    throw error;
  }

  return getOrderForCustomer(
    publicId,
    trackingToken,
  );
}

export async function reportManualPayment(
  publicId: string,
  trackingToken: string,
) {
  const order = await prisma.order.findUnique({
    where: { publicId },
    include: {
      payments: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });

  if (
    !order ||
    hashTrackingToken(trackingToken) !==
      order.trackingTokenHash
  ) {
    throw new HttpError(
      404,
      "Pedido não encontrado",
      "ORDER_NOT_FOUND",
    );
  }

  const payment = order.payments[0];

  if (
    !payment ||
    payment.provider !== "MANUAL_PIX"
  ) {
    throw new HttpError(
      409,
      "Este pedido não utiliza Pix manual",
      "NOT_MANUAL_PIX",
    );
  }

  if (order.status !== "PENDING_PAYMENT") {
    return getOrderForCustomer(
      publicId,
      trackingToken,
    );
  }

  if (!payment.reportedAt) {
    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        reportedAt: new Date(),
        statusDetail:
          "CUSTOMER_REPORTED_PAYMENT",
      },
    });
  }

  return getOrderForCustomer(
    publicId,
    trackingToken,
  );
}

export async function getOrderForCustomer(
  publicId: string,
  trackingToken: string,
) {
  let order = await prisma.order.findUnique({
    where: {
      publicId,
    },
    include: {
      items: {
        include: {
          options: true,
        },
      },
      payments: {
        orderBy: {
          createdAt: "desc",
        },
        take: 1,
      },
      statusHistory: {
        orderBy: {
          createdAt: "asc",
        },
      },
    },
  });

  if (
    !order ||
    hashTrackingToken(trackingToken) !==
      order.trackingTokenHash
  ) {
    throw new HttpError(
      404,
      "Pedido não encontrado",
      "ORDER_NOT_FOUND",
    );
  }

  const orderId = order.id;

  let payment = order.payments[0];

  /*
   * O webhook continua sendo o caminho principal.
   * Enquanto o pedido estiver aguardando pagamento,
   * esta consulta também confere o status diretamente
   * no Mercado Pago. Assim a tela do QR Code não fica
   * presa caso uma notificação atrase ou falhe.
   */
  if (
    order.status === "PENDING_PAYMENT" &&
    payment?.provider === "MERCADO_PAGO" &&
    payment.providerPaymentId
  ) {
    try {
      const providerPayment =
        await getMercadoPagoPayment(
          payment.providerPaymentId,
        );

      const providerStatus =
        mapPaymentStatus(
          providerPayment.status,
        );

      if (
        providerStatus !== payment.status ||
        providerPayment.status_detail !==
          payment.statusDetail
      ) {
        payment =
          await prisma.payment.update({
            where: {
              id: payment.id,
            },
            data: {
              status: providerStatus,
              statusDetail:
                providerPayment.status_detail,
              rawResponse:
                providerPayment as unknown as Prisma.InputJsonValue,
            },
          });
      }

      if (providerStatus === "APPROVED") {
        // updateMany funciona como trava atômica:
        // somente quem ainda encontrar PENDING_PAYMENT
        // é responsável por criar o histórico/WhatsApp.
        const promoted =
          await prisma.order.updateMany({
            where: {
              id: orderId,
              status:
                "PENDING_PAYMENT",
            },
            data: {
              status: "PAID",
              paidAt: new Date(),
            },
          });

        if (promoted.count === 1) {
          await prisma.orderStatusHistory.create({
            data: {
              orderId: orderId,
              status: "PAID",
              note:
                "Pagamento PIX aprovado",
            },
          });

          await sendOrderStatusWhatsApp(
            orderId,
            {
              source: "AUTO",
            },
          ).catch((error) => {
            console.error(
              "WhatsApp automatic notification failed",
              {
                orderId: orderId,
                error,
              },
            );
          });
        }

        const refreshed =
          await prisma.order.findUnique({
            where: {
              id: orderId,
            },
            include: {
              items: {
                include: {
                  options: true,
                },
              },
              payments: {
                orderBy: {
                  createdAt: "desc",
                },
                take: 1,
              },
              statusHistory: {
                orderBy: {
                  createdAt: "asc",
                },
              },
            },
          });

        if (refreshed) {
          order = refreshed;
          payment =
            refreshed.payments[0];
        }
      }
    } catch (error) {
      // Uma indisponibilidade momentânea do Mercado Pago
      // não deve derrubar a página do pedido. O próximo
      // polling tenta novamente e o webhook segue ativo.
      console.error(
        "Falha ao reconciliar pagamento PIX",
        {
          publicId,
          providerPaymentId:
            payment.providerPaymentId,
          error,
        },
      );
    }
  }

  return {
    trackingToken,
    order: {
      publicId: order.publicId,
      customerName:
        order.customerName,
      fulfillment:
        order.fulfillment,
      status: order.status,
      subtotalCents:
        order.subtotalCents,
      deliveryFeeCents:
        order.deliveryFeeCents,
      totalCents:
        order.totalCents,
      createdAt:
        order.createdAt,
      items: order.items,
      statusHistory:
        order.statusHistory,
    },
    payment: payment
      ? {
          provider:
            payment.provider,
          method:
            payment.method,
          cashChangeForCents:
            payment.cashChangeForCents,
          status: payment.status,
          statusDetail:
            payment.statusDetail,
          reportedAt:
            payment.reportedAt,
          qrCode:
            payment.qrCode,
          qrCodeBase64:
            payment.qrCodeBase64,
          ticketUrl:
            payment.ticketUrl,
          expiresAt:
            payment.expiresAt,
        }
      : null,
  };
}

