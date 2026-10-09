doc_events = {"Invoice": {"on_submit": "app.api.on_invoice_submit"}}
scheduler_events = {"hourly": ["app.api.sync_invoice"]}
after_migrate = "app.api.sync_invoice"
extend_doctype_class = {"Invoice": ["app.doctype.invoice.invoice.Invoice"]}
