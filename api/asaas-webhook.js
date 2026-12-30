// Webhook do Asaas: confirma taxa/comissao automaticamente.
// Seguranca: nao confia no aviso - busca o pagamento direto no Asaas com a
// chave do dono e so confirma se estiver recebido, com valor e referencia
// batendo com o banco. Repeticao do aviso nao confirma duas vezes.
const { sbAdmin, asaas } = require("./_ajuda");

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Metodo nao permitido" });
    const paymentId = req.body?.payment?.id;
    if (!paymentId) return res.status(200).json({ ok: true, ignorado: true });
    const payment = await asaas("/payments/" + encodeURIComponent(paymentId));
    const recebido = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(payment.status);
    if (!recebido) return res.status(200).json({ ok: true, status: payment.status });
    const m = String(payment.externalReference || "").match(/^leilao:(taxa|comissao):([0-9a-f-]{36})$/);
    if (!m) return res.status(200).json({ ok: true, ignorado: true });
    const [, tipo, itemId] = m;
    const items = await sbAdmin("/rest/v1/leilao_items?id=eq." + itemId + "&select=id,seller_id,title,duration_days,status,listing_fee_cents,fee_status,commission_cents,commission_status");
    const item = items?.[0];
    if (!item) return res.status(200).json({ ok: true, ignorado: true });
    const pagoCents = Math.round(Number(payment.value) * 100);
    const now = new Date().toISOString();
    if (tipo === "taxa") {
      if (item.fee_status === "confirmed") return res.status(200).json({ ok: true, ja: true });
      if (pagoCents < item.listing_fee_cents) return res.status(200).json({ ok: true, valor_menor: true });
      const patch = { fee_status: "confirmed", fee_confirmed_at: now };
      const entraNoAr = item.status === "pending";
      if (entraNoAr) {
        patch.status = "live";
        patch.approved_at = now;
        patch.starts_at = now;
        patch.ends_at = new Date(Date.now() + item.duration_days * 864e5).toISOString();
      }
      await sbAdmin("/rest/v1/leilao_items?id=eq." + itemId, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });
      if (entraNoAr) {
        await sbAdmin("/rest/v1/leilao_notifications", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: item.seller_id, item_id: item.id, kind: "approved", message: 'Seu item "' + item.title + '" entrou no ar. A contagem de ' + item.duration_days + " dia(s) comecou." }) }).catch(() => {});
      }
    } else {
      if (item.commission_status === "received") return res.status(200).json({ ok: true, ja: true });
      if (!item.commission_cents || pagoCents < item.commission_cents) return res.status(200).json({ ok: true, valor_menor: true });
      await sbAdmin("/rest/v1/leilao_items?id=eq." + itemId, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ commission_status: "received", commission_received_at: now }) });
    }
    return res.status(200).json({ ok: true, confirmado: tipo });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e).slice(0, 300) });
  }
};
