import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { FilePicker, FormActions, FormPage } from '../components/mes';

const initialFormData = {
  name: '',
  ledger_name: '',
  tally_expense_ledger_type: '',
  official_address: '',
  billing_address: '',
  GSTIN: '',
  PAN_no: '',
  contact_person: '',
  contact_number: '',
  email: '',
  customer_recommended: 'false',
  tds: false,
  tds_percent: '1',
  bank_name: '',
  account_number: '',
  account_type: '',
  IFSC: '',
  payment_details: '',
  credit_period_days: '',
};

export default function AddSupplierPage() {
  const navigate = useNavigate();
  const [formData, setFormData] = useState(initialFormData);
  const [certificate, setCertificate] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const handleChange = (event) => {
    const { name, value, type, checked } = event.target;
    setFormData((current) => ({
      ...current,
      [name]: type === 'checkbox' ? checked : value,
    }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const payload = new FormData();
      Object.entries(formData).forEach(([key, value]) => {
        if (typeof value === 'boolean') {
          payload.append(key, value ? 'true' : 'false');
        } else {
          payload.append(key, typeof value === 'string' ? value.trim() : value);
        }
      });
      if (certificate) payload.append('photo', certificate);
      await api.post('/suppliers', payload);
      navigate('/suppliers');
    } catch (err) {
      console.error('Failed to create supplier:', err);
      setError(err.response?.data?.error || 'Unable to create supplier. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormPage
      eyebrow="Vendors"
      title="Add supplier"
      subtitle="Create a new supplier record."
      error={error}
    >
      <form onSubmit={handleSubmit}>
        <div className="form-page-grid">
          <label htmlFor="name">
            <span className="field-label">Supplier name<span className="required-mark">*</span></span>
            <input id="name" type="text" name="name" value={formData.name} onChange={handleChange} placeholder="e.g., ABC Engineering" required disabled={submitting} />
          </label>
          <label htmlFor="ledger_name">
            Ledger name
            <input
              id="ledger_name"
              type="text"
              name="ledger_name"
              value={formData.ledger_name}
              onChange={handleChange}
              placeholder="Exact Tally ledger name"
              disabled={submitting}
            />
          </label>
          <label htmlFor="tally_expense_ledger_type">
            Product / service type
            <select
              id="tally_expense_ledger_type"
              name="tally_expense_ledger_type"
              value={formData.tally_expense_ledger_type}
              onChange={handleChange}
              disabled={submitting}
            >
              <option value="">Select type</option>
              <option value="labour">Labour</option>
              <option value="labour_service">Labour Service</option>
              <option value="consumable">Consumable</option>
              <option value="raw_material">Raw Material</option>
              <option value="spares_and_tools">Spares and Tools</option>
            </select>
          </label>
          <label htmlFor="GSTIN">
            <span className="field-label">GSTIN<span className="required-mark">*</span></span>
            <input id="GSTIN" type="text" name="GSTIN" value={formData.GSTIN} onChange={handleChange} placeholder="e.g., 29ABCDE1234F1Z5" required disabled={submitting} />
          </label>
          <label htmlFor="PAN_no">
            PAN
            <input id="PAN_no" type="text" name="PAN_no" value={formData.PAN_no} onChange={handleChange} placeholder="e.g., ABCDE1234F" disabled={submitting} />
          </label>
          <label htmlFor="customer_recommended">
            Supplier type
            <select id="customer_recommended" name="customer_recommended" value={formData.customer_recommended} onChange={handleChange} disabled={submitting}>
              <option value="false">Standard</option>
              <option value="true">Customer recommended</option>
            </select>
          </label>
          <label htmlFor="tds" className="master-field-checkbox" style={{ alignSelf: 'end' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <input
                id="tds"
                type="checkbox"
                name="tds"
                checked={Boolean(formData.tds)}
                onChange={handleChange}
                disabled={submitting}
              />
              TDS
            </span>
          </label>
          {formData.tds ? (
            <label htmlFor="tds_percent">
              TDS %
              <input
                id="tds_percent"
                type="number"
                min="0"
                step="0.01"
                name="tds_percent"
                value={formData.tds_percent}
                onChange={handleChange}
                disabled={submitting}
                placeholder="1"
              />
            </label>
          ) : null}
          <label htmlFor="official_address" className="form-span-2">
            Official address
            <input id="official_address" type="text" name="official_address" value={formData.official_address} onChange={handleChange} placeholder="Registered office address" disabled={submitting} />
          </label>
          <label htmlFor="billing_address" className="form-span-2">
            Billing address
            <input id="billing_address" type="text" name="billing_address" value={formData.billing_address} onChange={handleChange} placeholder="Billing address" disabled={submitting} />
          </label>
          <label htmlFor="contact_person">
            Contact person
            <input id="contact_person" type="text" name="contact_person" value={formData.contact_person} onChange={handleChange} placeholder="Primary contact" disabled={submitting} />
          </label>
          <label htmlFor="contact_number">
            Contact number
            <input id="contact_number" type="tel" name="contact_number" value={formData.contact_number} onChange={handleChange} placeholder="Phone number" disabled={submitting} />
          </label>
          <label htmlFor="email" className="form-span-2">
            Email
            <input id="email" type="email" name="email" value={formData.email} onChange={handleChange} placeholder="supplier@example.com" disabled={submitting} />
          </label>
          <p className="form-page-section-title form-span-2">Bank details</p>
          <label htmlFor="bank_name">
            Bank name
            <input id="bank_name" type="text" name="bank_name" value={formData.bank_name} onChange={handleChange} placeholder="Bank name" disabled={submitting} />
          </label>
          <label htmlFor="account_number">
            Account number
            <input id="account_number" type="text" name="account_number" value={formData.account_number} onChange={handleChange} placeholder="Supplier account number" disabled={submitting} />
          </label>
          <label htmlFor="account_type">
            Account type
            <input id="account_type" type="text" name="account_type" value={formData.account_type} onChange={handleChange} placeholder="e.g., Current" disabled={submitting} />
          </label>
          <label htmlFor="IFSC">
            IFSC
            <input id="IFSC" type="text" name="IFSC" value={formData.IFSC} onChange={handleChange} placeholder="Bank IFSC" disabled={submitting} />
          </label>
          <label htmlFor="credit_period_days">
            Due date credit days
            <input
              id="credit_period_days"
              type="number"
              min="0"
              step="1"
              name="credit_period_days"
              value={formData.credit_period_days}
              onChange={handleChange}
              placeholder="e.g., 60"
              disabled={submitting}
            />
          </label>
          <label htmlFor="payment_details" className="form-span-2">
            Payment details
            <input id="payment_details" type="text" name="payment_details" value={formData.payment_details} onChange={handleChange} placeholder="Terms or payment notes" disabled={submitting} />
          </label>
          <label htmlFor="certificate" className="form-span-2">
            ISO certificate
            <FilePicker
              id="certificate"
              accept="image/*,application/pdf"
              disabled={submitting}
              fileName={certificate?.name}
              label={certificate ? 'Replace file' : 'Choose file'}
              onChange={setCertificate}
            />
          </label>
        </div>
        <FormActions
          saving={submitting}
          onCancel={() => navigate('/suppliers')}
          saveLabel={submitting ? 'Creating…' : 'Create supplier'}
        />
      </form>
    </FormPage>
  );
}
