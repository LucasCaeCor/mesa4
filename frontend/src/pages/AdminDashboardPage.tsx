import {
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Banknote,
  CheckCircle2,
  Clock3,
  Eye,
  MapPin,
  MessageCircle,
  PackageCheck,
  RefreshCw,
  UserRound,
  X,
  Trash2,
  PauseCircle,
  PlayCircle,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { AdminNav } from "../components/AdminNav";
import { api, adminApi, clearAndroidAdminSession } from "../lib/api";
import { formatMoney } from "../lib/format";
import type { OrderStatus, StoreResponse } from "../types";
import {
  useNewOrderAlerts,
  useStoreOpenMode,
} from "../hooks/useStoreOpenMode";

type AdminPayment = {
  id: string;
  provider: string;
  method: string;
  providerPaymentId?: string;
  status: string;
  statusDetail?: string;
  cashChangeForCents?: number | null;
  amountCents: number;
  reportedAt?: string;
  createdAt: string;
};

type OrderOption = {
  id: string;
  groupName?: string;
  optionName: string;
  unitPriceCents?: number;
  quantity?: number;
};

type AdminOrderItem = {
  id: string;
  quantity: number;
  productName: string;
  unitPriceCents: number;
  lineTotalCents: number;
  notes?: string;
  options: OrderOption[];
};

type StatusHistoryEntry = {
  id: string;
  status: OrderStatus;
  note?: string;
  createdAt: string;
};

type AdminOrder = {
  id: string;
  publicId: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  customerDocument?: string;
  whatsappOptIn?: boolean | null;
  fulfillment: "DELIVERY" | "PICKUP";
  deliveryZoneName?: string;
  postalCode?: string;
  street?: string;
  number?: string;
  complement?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  reference?: string;
  notes?: string;
  subtotalCents: number;
  deliveryFeeCents: number;
  deliveryDistanceMeters?: number;
  deliveryDurationSeconds?: number;
  discountCents: number;
  totalCents: number;
  status: OrderStatus;
  paidAt?: string;
  canceledAt?: string;
  createdAt: string;
  updatedAt: string;
  payments: AdminPayment[];
  items: AdminOrderItem[];
  statusHistory: StatusHistoryEntry[];
};

type Dashboard = {
  openOrders: number;
  paidToday: number;
  revenueTodayCents: number;
};

type StatusUpdateInput = {
  order: AdminOrder;
  status: OrderStatus;
};

type WhatsAppPrompt = {
  order: AdminOrder;
  status: OrderStatus;
};

const flow: OrderStatus[] = [
  "PAID",
  "CONFIRMED",
  "PREPARING",
  "READY",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELED",
];

const labels: Record<OrderStatus, string> = {
  PENDING_PAYMENT: "Aguardando PIX",
  PAID: "Pago",
  CONFIRMED: "Confirmado",
  PREPARING: "Preparando",
  READY: "Pronto",
  OUT_FOR_DELIVERY: "Em entrega",
  DELIVERED: "Entregue",
  CANCELED: "Cancelado",
};

const paymentLabels: Record<string, string> = {
  PENDING: "Aguardando pagamento",
  APPROVED: "Aprovado",
  IN_PROCESS: "Em análise",
  REJECTED: "Recusado",
  CANCELED: "Cancelado",
  REFUNDED: "Estornado",
  EXPIRED: "Expirado",
};

function normalizeWhatsAppPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");

  if (
    digits.startsWith("55") &&
    (digits.length === 12 || digits.length === 13)
  ) {
    return digits;
  }

  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }

  return digits;
}

function statusMessage(
  order: AdminOrder,
  status: OrderStatus,
) {
  const firstName =
    order.customerName.trim().split(/\s+/)[0] ||
    order.customerName;

  const messages: Record<OrderStatus, string> = {
    PENDING_PAYMENT:
      "Seu pedido foi recebido e estamos aguardando a confirmação do pagamento.",
    PAID:
      "Recebemos o pagamento do seu pedido. Obrigado!",
    CONFIRMED:
      "Seu pedido foi confirmado pela loja.",
    PREPARING:
      "Seu pedido já está sendo preparado. 🍔",
    READY:
      order.fulfillment === "PICKUP"
        ? "Seu pedido está pronto para retirada."
        : "Seu pedido está pronto e será encaminhado para entrega.",
    OUT_FOR_DELIVERY:
      "Seu pedido saiu para entrega. 🛵",
    DELIVERED:
      "Seu pedido foi entregue. Bom apetite!",
    CANCELED:
      "Seu pedido foi cancelado. Entre em contato com a loja em caso de dúvida.",
  };

  return [
    `Olá, ${firstName}!`,
    "",
    messages[status],
    "",
    `Pedido: *${order.publicId}*`,
    `Status: *${labels[status]}*`,
    `Total: *${formatMoney(order.totalCents)}*`,
    "",
    "Mesa IV Burgers 🍔",
  ].join("\n");
}

function openWhatsApp(
  order: AdminOrder,
  status = order.status,
) {
  const phone = normalizeWhatsAppPhone(
    order.customerPhone,
  );

  if (phone.length < 12) {
    window.alert(
      "O telefone deste cliente parece estar incompleto.",
    );
    return;
  }

  const message = statusMessage(order, status);
  const url =
    `https://wa.me/${phone}` +
    `?text=${encodeURIComponent(message)}`;

  window.open(
    url,
    "_blank",
    "noopener,noreferrer",
  );
}

function formatDistance(meters?: number) {
  if (!meters) {
    return "Não calculada";
  }

  return `${(meters / 1000).toFixed(1)} km`;
}

function formatDuration(seconds?: number) {
  if (!seconds) {
    return "Não calculado";
  }

  return `${Math.max(1, Math.ceil(seconds / 60))} min`;
}

function paymentProviderLabel(payment?: AdminPayment) {
  const labels: Record<string, string> = {
    PIX: "Pix",
    CASH: "Dinheiro",
    CARD: "Cartão",
    DEBIT: "Débito",
    CREDIT: "Crédito",
    TICKET: "Ticket",
    VR_ALIMENTACAO: "VR Alimentação",
    VR_REFEICAO: "VR Refeição",
    PLUXEE: "Pluxee",
    DEBIT_ELO: "Débito · Elo",
    DEBIT_VISA: "Débito · Visa",
    DEBIT_MASTERCARD: "Débito · Mastercard",
    CREDIT_ELO: "Crédito · Elo",
    CREDIT_VISA: "Crédito · Visa",
    CREDIT_MASTERCARD: "Crédito · Mastercard",
    CREDIT_HIPER: "Crédito · Hiper",
    CREDIT_HIPERCARD: "Crédito · Hipercard",
    CREDIT_AMEX: "Crédito · American Express",
    TICKET_ALIMENTACAO: "Ticket Alimentação",
    TICKET_REFEICAO: "Ticket Refeição",
    PLUXEE_ALIMENTACAO: "Pluxee Alimentação",
    PLUXEE_REFEICAO: "Pluxee Refeição",
  };

  const base = payment?.method
    ? labels[payment.method] ?? payment.method
    : "Não informado";

  if (
    payment?.method === "CASH" &&
    payment.cashChangeForCents
  ) {
    return `${base} · troco para ${formatMoney(
      payment.cashChangeForCents,
    )}`;
  }

  return base;
}
export function AdminDashboardPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  /* MESA4_STORE_OPEN_MODE */
  const storeMode = useStoreOpenMode();
  /* MESA4_V33_MANUAL_STORE_TOGGLE — independente do modo de alertas sonoros. */
  const storeStatus = useQuery({
    queryKey: ["store"],
    queryFn: () => api<StoreResponse>("/store", { cache: "no-store" }),
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const toggleAcceptingOrders = useMutation({
    mutationFn: (acceptingOrders: boolean) =>
      adminApi<{ acceptingOrders: boolean }>(
        "/admin/store/accepting-orders",
        {
          method: "PATCH",
          body: JSON.stringify({ acceptingOrders }),
        },
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["store"] }),
        queryClient.invalidateQueries({ queryKey: ["admin-settings"] }),
      ]),
  });
  const manuallyClosed = storeStatus.data?.settings?.acceptingOrders === false;
  function changeStoreAcceptance() {
    if (!storeStatus.data?.settings || toggleAcceptingOrders.isPending) return;
    const next = !storeStatus.data.settings.acceptingOrders;
    if (
      !next &&
      !window.confirm(
        "Fechar a loja para novos pedidos?\n\nOs pedidos já recebidos continuarão no painel. A loja só voltará a receber pedidos quando você reabrir manualmente.",
      )
    ) return;
    toggleAcceptingOrders.mutate(next);
  }
  const [selectedOrderId, setSelectedOrderId] =
    useState<string | null>(null);
  const [whatsappPrompt, setWhatsappPrompt] =
    useState<WhatsAppPrompt | null>(null);

  const orders = useQuery({
    queryKey: ["admin-orders"],
    queryFn: () =>
      adminApi<AdminOrder[]>("/admin/orders"),
    refetchInterval: 10000,
    refetchIntervalInBackground:
      storeMode.enabled,
    retry: false,
  });

  
  const newOrderAlert = useNewOrderAlerts(
    orders.data,
    storeMode,
  );
  const dashboard = useQuery({
    queryKey: ["admin-dashboard"],
    queryFn: () =>
      adminApi<Dashboard>("/admin/dashboard"),
    refetchInterval: 15000,
    retry: false,
  });

  const selectedOrder = useMemo(
    () =>
      orders.data?.find(
        (order) => order.id === selectedOrderId,
      ) ?? null,
    [orders.data, selectedOrderId],
  );

  /* MESA4_PUSH_DEEP_LINK_V17_2 */
  useEffect(() => {
    if (!orders.data?.length) {
      return;
    }

    const url =
      new URL(window.location.href);

    const publicId =
      url.searchParams.get("pedido");

    if (!publicId) {
      return;
    }

    const target =
      orders.data.find(
        (order) =>
          order.publicId === publicId,
      );

    if (!target) {
      return;
    }

    setSelectedOrderId(target.id);

    url.searchParams.delete("pedido");

    window.history.replaceState(
      {},
      "",
      url.pathname +
        url.search +
        url.hash,
    );
  }, [orders.data]);

  const update = useMutation({
    mutationFn: ({
      order,
      status,
    }: StatusUpdateInput) =>
      adminApi(`/admin/orders/${order.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      }),
    onSuccess(_result, variables) {
      queryClient.invalidateQueries({
        queryKey: ["admin-orders"],
      });
      queryClient.invalidateQueries({
        queryKey: ["admin-dashboard"],
      });

      if (
        variables.order.customerPhone &&
        variables.order.whatsappOptIn !== false
      ) {
        setWhatsappPrompt({
          order: variables.order,
          status: variables.status,
        });
      }
    },
  });


  /* MESA4_DELETE_CANCELED_ORDER_UI_V31 */
  const deleteOrder = useMutation({
    mutationFn: (orderId: string) =>
      adminApi<{
        ok: true;
        deletedOrderId: string;
        publicId: string;
      }>(`/admin/orders/${orderId}`, {
        method: "DELETE",
      }),
    onSuccess() {
      setSelectedOrderId(null);

      queryClient.invalidateQueries({
        queryKey: ["admin-orders"],
      });

      queryClient.invalidateQueries({
        queryKey: ["admin-dashboard"],
      });
    },
  });

  useEffect(() => {
    if (!selectedOrder && selectedOrderId) {
      setSelectedOrderId(null);
    }
  }, [selectedOrder, selectedOrderId]);

  useEffect(() => {
    const modalOpen =
      Boolean(selectedOrderId) ||
      Boolean(whatsappPrompt);

    if (!modalOpen) {
      return;
    }

    const previousOverflow =
      document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }

      if (whatsappPrompt) {
        setWhatsappPrompt(null);
      } else {
        setSelectedOrderId(null);
      }
    }

    window.addEventListener(
      "keydown",
      closeOnEscape,
    );

    return () => {
      document.body.style.overflow =
        previousOverflow;
      window.removeEventListener(
        "keydown",
        closeOnEscape,
      );
    };
  }, [selectedOrderId, whatsappPrompt]);

  if (
    orders.error &&
    (orders.error as { status?: number }).status ===
      401
  ) {
    localStorage.removeItem("mesa4.admin.token",
    );
    navigate("/admin/login");
    return null;
  }

  function changeStatus(
    order: AdminOrder,
    status: OrderStatus,
  ) {
    if (
      status === "CANCELED" &&
      !window.confirm(
        `Cancelar o pedido ${order.publicId}?\n\nDepois de cancelado, você poderá excluí-lo permanentemente.`,
      )
    ) {
      return;
    }

    update.mutate({ order, status });
  }

  function deleteCanceledOrder(
    order: AdminOrder,
  ) {
    if (order.status !== "CANCELED") {
      window.alert(
        "Somente pedidos cancelados podem ser excluídos.",
      );
      return;
    }

    const confirmed =
      window.confirm(
        `Excluir permanentemente o pedido ${order.publicId}?\n\nEssa ação apaga o pedido, itens, adicionais, pagamentos, histórico e registros vinculados. Não é possível desfazer.`,
      );

    if (!confirmed) {
      return;
    }

    const finalConfirmation =
      window.confirm(
        "Última confirmação: excluir definitivamente este pedido cancelado?",
      );

    if (!finalConfirmation) {
      return;
    }

    deleteOrder.mutate(order.id);
  }

  function renderStatusButtons(order: AdminOrder) {
    const payment = order.payments?.[0];
    const isManualPix =
      payment?.provider === "MANUAL_PIX";

    return flow.map((status) => {
      if (
        status === "PAID" &&
        !isManualPix &&
        order.status === "PENDING_PAYMENT"
      ) {
        return null;
      }

      const buttonLabel =
        status === "PAID" && isManualPix
          ? "Confirmar Pix manual"
          : status === "PAID" &&
              payment?.provider === "PAY_ON_DELIVERY"
            ? "Confirmar pagamento"
            : labels[status];

      return (
        <button
          key={status}
          type="button"
          disabled={
            update.isPending ||
            order.status === status
          }
          onClick={() =>
            changeStatus(order, status)
          }
        >
          {buttonLabel}
        </button>
      );
    });
  }

  return (
    <main className="admin-page">
      <AdminNav />

      <header className="admin-header">
        <div>
          <small>Painel de pedidos</small>
          <h1>Mesa IV Burgers</h1>
        </div>

        <div>
                    <div className="store-mode-controls">
            <button
              className={`store-mode-button ${
                storeMode.enabled ? "active" : ""
              }`}
              type="button"
              onClick={() => {
                if (storeMode.enabled) {
                  storeMode.deactivate();
                } else {
                  void storeMode.activate();
                }
              }}
            >
              <span className="store-mode-dot" />
              {storeMode.enabled
                ? "Alertas ligados"
                : "Ativar alertas"}
            </button>

            {storeMode.enabled && (
              <button
                className="store-sound-test"
                type="button"
                onClick={() =>
                  void storeMode.testSound()
                }
              >
                🔊 Testar som
              </button>
            )}

            {storeMode.enabled &&
              !storeMode.audioReady && (
                <small className="store-audio-warning">
                  Clique em “Testar som” para liberar
                  o áudio nesta sessão.
                </small>
              )}
          </div>

<button
            className="secondary"
            type="button"
            onClick={() =>
              queryClient.invalidateQueries()
            }
          >
            <RefreshCw />
            Atualizar
          </button>
        </div>
      </header>

      <section
        className={`admin-store-control ${manuallyClosed ? "paused" : "enabled"}`}
        aria-live="polite"
      >
        <div className="admin-store-control-info">
          <small>Recebimento de pedidos</small>
          <strong>
            {!storeStatus.data
              ? "Status da loja indisponível"
              : manuallyClosed
                ? "Loja fechada manualmente"
                : storeStatus.data.availability.isOpen
                  ? "Loja aberta e recebendo pedidos"
                  : "Loja habilitada, fora do horário"}
          </strong>
          <span>
            {manuallyClosed
              ? "Novos pedidos estão bloqueados. Os pedidos anteriores continuam normalmente."
              : "O horário de funcionamento continua sendo respeitado, mesmo após reabrir."}
          </span>
        </div>
        <button
          type="button"
          className={`admin-store-toggle ${manuallyClosed ? "reopen" : "pause"}`}
          disabled={!storeStatus.data?.settings || toggleAcceptingOrders.isPending}
          onClick={changeStoreAcceptance}
        >
          {manuallyClosed ? <PlayCircle size={20} /> : <PauseCircle size={20} />}
          {toggleAcceptingOrders.isPending
            ? "Salvando..."
            : manuallyClosed
              ? "Reabrir loja"
              : "Fechar loja"}
        </button>
        {toggleAcceptingOrders.error && (
          <p className="error-text admin-store-error">
            {toggleAcceptingOrders.error.message}
          </p>
        )}
        {storeStatus.isError && (
          <p className="error-text admin-store-error">
            Não foi possível consultar o funcionamento da loja. Confira a API.
          </p>
        )}
      </section>
{newOrderAlert.latestOrder && (
        <section
          className="new-order-alert"
          role="alert"
          aria-live="assertive"
        >
          <span className="new-order-alert-icon">
            🔔
          </span>

          <div className="new-order-alert-copy">
            <strong>
              {newOrderAlert.newOrderCount > 1
                ? `${newOrderAlert.newOrderCount} novos pedidos`
                : "Novo pedido"}
            </strong>
            <span>
              {newOrderAlert.latestOrder.publicId} ·{" "}
              {newOrderAlert.latestOrder.customerName}
            </span>
            <small>
              {formatMoney(
                newOrderAlert.latestOrder.totalCents,
              )}
            </small>
          </div>

          <button
            type="button"
            onClick={() => {
              const orderId =
                newOrderAlert.latestOrder?.id;

              if (!orderId) {
                return;
              }

              newOrderAlert.acknowledge(orderId);

              document
                .getElementById(
                  `admin-order-${orderId}`,
                )
                ?.scrollIntoView({
                  behavior: "smooth",
                  block: "center",
                });
            }}
          >
            Ver pedido
          </button>
        </section>
      )}

      <section className="stats">
        <article>
          <span>Pedidos abertos</span>
          <strong>
            {dashboard.data?.openOrders ?? 0}
          </strong>
        </article>

        <article>
          <span>Pagos hoje</span>
          <strong>
            {dashboard.data?.paidToday ?? 0}
          </strong>
        </article>

        <article>
          <span>Faturamento hoje</span>
          <strong>
            {formatMoney(
              dashboard.data?.revenueTodayCents ??
                0,
            )}
          </strong>
        </article>
      </section>

      <section className="admin-orders">
        <div className="section-title">
          <h2>Pedidos recentes</h2>
          <span>Atualização automática</span>
        </div>

        {orders.data?.map((order) => {
          const payment = order.payments?.[0];
          const isManualPix =
            payment?.provider === "MANUAL_PIX";
          const customerReported =
            Boolean(payment?.reportedAt);

          return (
            <article
              id={`admin-order-${order.id}`}
              className={`admin-order ${
                newOrderAlert.highlightedOrderIds.has(
                  order.id,
                )
                  ? "new-order-highlight"
                  : ""
              }`}
              onClick={() =>
                newOrderAlert.acknowledge(order.id)
              }
              key={order.id}
            >
              <div className="admin-order-head">
                <div>
                  <span
                    className={`status-chip ${order.status.toLowerCase()}`}
                  >
                    {labels[order.status]}
                  </span>

                  <h3>{order.publicId}</h3>
                  <p>
                    {order.customerName} ·{" "}
                    {order.customerPhone}
                  </p>

                  <div className="payment-provider-row">
                    <span className="payment-provider-chip">
                      <Banknote />
                      {paymentProviderLabel(payment)}
                    </span>

                    {isManualPix &&
                      order.status ===
                        "PENDING_PAYMENT" && (
                        <span
                          className={`manual-report-chip ${
                            customerReported
                              ? "reported"
                              : ""
                          }`}
                        >
                          {customerReported
                            ? "Cliente informou pagamento"
                            : "Aguardando cliente pagar"}
                        </span>
                      )}
                  </div>
                </div>

                <div>
                  <strong>
                    {formatMoney(order.totalCents)}
                  </strong>
                  <small>
                    {new Date(
                      order.createdAt,
                    ).toLocaleString("pt-BR")}
                  </small>
                </div>
              </div>

              <div className="admin-order-body">
                <div>
                  {order.items.map((item) => (
                    <p key={item.id}>
                      <b>{item.quantity}x</b>{" "}
                      {item.productName}
                      <small>
                        {item.options
                          .map(
                            (option) =>
                              option.optionName,
                          )
                          .join(", ")}
                      </small>
                    </p>
                  ))}
                </div>

                <div>
                  <b>
                    {order.fulfillment ===
                    "DELIVERY"
                      ? "Entrega"
                      : "Retirada"}
                  </b>

                  {order.fulfillment ===
                    "DELIVERY" && (
                    <p>
                      {order.street}, {order.number} —{" "}
                      {order.neighborhood}
                    </p>
                  )}
                </div>
              </div>

              <div className="status-actions">
                {renderStatusButtons(order)}
              </div>

              <div className="order-card-actions">
                <button
                  className="secondary"
                  type="button"
                  onClick={() =>
                    setSelectedOrderId(order.id)
                  }
                >
                  <Eye />
                  Ver pedido
                </button>

                <button
                  className="secondary whatsapp-manual-button"
                  type="button"
                  disabled={!order.customerPhone}
                  title="Abrir conversa manual com mensagem pronta"
                  onClick={() =>
                    openWhatsApp(order)
                  }
                >
                  <MessageCircle />
                  Avisar cliente
                </button>
                              {order.status ===
                  "CANCELED" && (
                  <button
                    className="danger-order-delete"
                    type="button"
                    disabled={
                      deleteOrder.isPending
                    }
                    onClick={() =>
                      deleteCanceledOrder(
                        order,
                      )
                    }
                  >
                    <Trash2 />
                    Excluir pedido
                  </button>
                )}
</div>

              {deleteOrder.error && (
                <p className="error-text">
                  {deleteOrder.error.message}
                </p>
              )}

              {update.error && (
                <p className="error-text">
                  {update.error.message}
                </p>
              )}
            </article>
          );
        })}
      </section>

      {selectedOrder && (
        <div
          className="order-detail-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setSelectedOrderId(null);
            }
          }}
        >
          <aside
            className="order-detail-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={`Detalhes do pedido ${selectedOrder.publicId}`}
          >
            <header className="order-detail-header">
              <div>
                <small>Detalhes do pedido</small>
                <h2>{selectedOrder.publicId}</h2>
                <span
                  className={`status-chip ${selectedOrder.status.toLowerCase()}`}
                >
                  {labels[selectedOrder.status]}
                </span>
              </div>

              <button
                className="icon-button"
                type="button"
                aria-label="Fechar detalhes"
                onClick={() =>
                  setSelectedOrderId(null)
                }
              >
                <X />
              </button>
            </header>

            <div className="order-detail-content">
              <section className="order-detail-section">
                <h3>
                  <UserRound />
                  Cliente
                </h3>

                <div className="order-detail-grid">
                  <div>
                    <span>Nome</span>
                    <strong>
                      {selectedOrder.customerName}
                    </strong>
                  </div>

                  <div>
                    <span>Telefone</span>
                    <strong>
                      {selectedOrder.customerPhone}
                    </strong>
                  </div>
                </div>
              </section>

              <section className="order-detail-section">
                <h3>
                  <PackageCheck />
                  Pedido
                </h3>

                <div className="order-detail-items">
                  {selectedOrder.items.map((item) => (
                    <article key={item.id}>
                      <div>
                        <strong>
                          {item.quantity}x{" "}
                          {item.productName}
                        </strong>
                        <span>
                          {formatMoney(
                            item.lineTotalCents,
                          )}
                        </span>
                      </div>

                      {item.options.length > 0 && (
                        <ul>
                          {item.options.map(
                            (option) => (
                              <li key={option.id}>
                                {option.groupName
                                  ? `${option.groupName}: `
                                  : ""}
                                {option.optionName}
                                {option.unitPriceCents
                                  ? ` (+${formatMoney(
                                      option.unitPriceCents,
                                    )})`
                                  : ""}
                              </li>
                            ),
                          )}
                        </ul>
                      )}

                      {item.notes && (
                        <small>
                          Observação: {item.notes}
                        </small>
                      )}
                    </article>
                  ))}
                </div>

                {selectedOrder.notes && (
                  <div className="order-general-notes">
                    <span>
                      Observação do pedido
                    </span>
                    <p>{selectedOrder.notes}</p>
                  </div>
                )}
              </section>

              <section className="order-detail-section">
                <h3>
                  <MapPin />
                  {selectedOrder.fulfillment ===
                  "DELIVERY"
                    ? "Entrega"
                    : "Retirada"}
                </h3>

                {selectedOrder.fulfillment ===
                "DELIVERY" ? (
                  <>
                    <p className="order-address">
                      {selectedOrder.street},{" "}
                      {selectedOrder.number}
                      {selectedOrder.complement
                        ? ` — ${selectedOrder.complement}`
                        : ""}
                      <br />
                      {selectedOrder.neighborhood} —{" "}
                      {selectedOrder.city}/
                      {selectedOrder.state}
                      <br />
                      CEP {selectedOrder.postalCode}
                    </p>

                    {selectedOrder.reference && (
                      <p className="order-reference">
                        Referência:{" "}
                        {selectedOrder.reference}
                      </p>
                    )}

                    <div className="order-detail-grid">
                      <div>
                        <span>Distância</span>
                        <strong>
                          {formatDistance(
                            selectedOrder.deliveryDistanceMeters,
                          )}
                        </strong>
                      </div>

                      <div>
                        <span>Trajeto estimado</span>
                        <strong>
                          {formatDuration(
                            selectedOrder.deliveryDurationSeconds,
                          )}
                        </strong>
                      </div>
                    </div>
                  </>
                ) : (
                  <p>
                    O cliente retirará o pedido na loja.
                  </p>
                )}
              </section>

              <section className="order-detail-section">
                <h3>
                  <Banknote />
                  Pagamento e valores
                </h3>

                <div className="order-detail-grid">
                  <div>
                    <span>Forma</span>
                    <strong>
                      {paymentProviderLabel(selectedOrder.payments?.[0])}
                    </strong>
                  </div>

                  <div>
                    <span>Status</span>
                    <strong>
                      {paymentLabels[
                        selectedOrder.payments?.[0]
                          ?.status
                      ] ??
                        selectedOrder.payments?.[0]
                          ?.status ??
                        "Não informado"}
                    </strong>
                  </div>
                </div>

                {selectedOrder.payments?.[0]
                  ?.reportedAt && (
                  <p className="manual-payment-alert">
                    O cliente informou que realizou o
                    Pix em{" "}
                    {new Date(
                      selectedOrder.payments[0]
                        .reportedAt as string,
                    ).toLocaleString("pt-BR")}
                    . Confira o banco antes de confirmar.
                  </p>
                )}

                <div className="order-values">
                  <div>
                    <span>Subtotal</span>
                    <strong>
                      {formatMoney(
                        selectedOrder.subtotalCents,
                      )}
                    </strong>
                  </div>

                  <div>
                    <span>Entrega</span>
                    <strong>
                      {formatMoney(
                        selectedOrder.deliveryFeeCents,
                      )}
                    </strong>
                  </div>

                  {selectedOrder.discountCents > 0 && (
                    <div>
                      <span>Desconto</span>
                      <strong>
                        -
                        {formatMoney(
                          selectedOrder.discountCents,
                        )}
                      </strong>
                    </div>
                  )}

                  <div className="order-total-row">
                    <span>Total</span>
                    <strong>
                      {formatMoney(
                        selectedOrder.totalCents,
                      )}
                    </strong>
                  </div>
                </div>
              </section>

              <section className="order-detail-section">
                <h3>
                  <Clock3 />
                  Histórico
                </h3>

                <div className="admin-order-timeline">
                  {selectedOrder.statusHistory.map(
                    (entry) => (
                      <div key={entry.id}>
                        <span>
                          <CheckCircle2 />
                        </span>

                        <div>
                          <strong>
                            {labels[entry.status]}
                          </strong>
                          <small>
                            {new Date(
                              entry.createdAt,
                            ).toLocaleString("pt-BR")}
                          </small>
                          {entry.note && (
                            <p>{entry.note}</p>
                          )}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              </section>
            </div>

            <footer className="order-detail-footer">
              <div className="status-actions">
                {renderStatusButtons(selectedOrder)}
              </div>

                            {selectedOrder.status ===
                "CANCELED" && (
                <div className="canceled-order-danger-zone">
                  <div>
                    <strong>
                      Pedido cancelado
                    </strong>
                    <small>
                      Exclua somente se não precisar mais manter este pedido no painel.
                    </small>
                  </div>

                  <button
                    className="danger-order-delete"
                    type="button"
                    disabled={
                      deleteOrder.isPending
                    }
                    onClick={() =>
                      deleteCanceledOrder(
                        selectedOrder,
                      )
                    }
                  >
                    <Trash2 />
                    {deleteOrder.isPending
                      ? "Excluindo..."
                      : "Excluir pedido permanentemente"}
                  </button>
                </div>
              )}

<button
                className="primary"
                type="button"
                disabled={!selectedOrder.customerPhone}
                onClick={() =>
                  openWhatsApp(selectedOrder)
                }
              >
                <MessageCircle />
                Avisar cliente no WhatsApp
              </button>
            </footer>
          </aside>
        </div>
      )}

      {whatsappPrompt && (
        <div
          className="whatsapp-prompt-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setWhatsappPrompt(null);
            }
          }}
        >
          <section
            className="whatsapp-prompt"
            role="dialog"
            aria-modal="true"
            aria-label="Avisar cliente pelo WhatsApp"
          >
            <div className="whatsapp-prompt-icon">
              <MessageCircle />
            </div>

            <h2>Status atualizado</h2>
            <p>
              O pedido{" "}
              <strong>
                {whatsappPrompt.order.publicId}
              </strong>{" "}
              agora está como{" "}
              <strong>
                {labels[whatsappPrompt.status]}
              </strong>
              .
            </p>

            <p>
              Deseja abrir o WhatsApp do cliente com a
              mensagem pronta?
            </p>

            <div className="whatsapp-prompt-actions">
              <button
                className="secondary"
                type="button"
                onClick={() =>
                  setWhatsappPrompt(null)
                }
              >
                Agora não
              </button>

              <button
                className="primary"
                type="button"
                onClick={() => {
                  openWhatsApp(
                    whatsappPrompt.order,
                    whatsappPrompt.status,
                  );
                  setWhatsappPrompt(null);
                }}
              >
                <MessageCircle />
                Abrir WhatsApp
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
