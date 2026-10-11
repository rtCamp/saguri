import apiFetch from '@wordpress/api-fetch';
/** Save an invoice through the REST endpoint. */
export function submitInvoice() {
  return apiFetch({path: '/demo/v1/invoice', method: 'POST'});
}
