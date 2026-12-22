import { Navigate, Outlet, Route, Routes, useParams, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/authContext';
import { DialogProvider } from './components/dialog';
import { SocketProvider } from './socket/socketContext';
import LoginPage from './auth/LoginPage';
import AttendancePage from './attendance/attendance';
import EmployeesPage from './employees/EmployeesPage';
import AddEmployeePage from './employees/AddEmployeePage';
import EmployeeDetailsPage from './employees/EmployeeDetailsPage';
import SuppliersPage from './suppliers/SuppliersPage';
import AddSupplierPage from './suppliers/AddSupplierPage';
import SupplierDetailsPage from './suppliers/SupplierDetailsPage';
import HomePage from './home/HomePage';
import SampleShopCardsPage from './home/SampleShopCardsPage';
import { MastersNavProvider } from './context/MastersNavContext';
import { InvoiceUploadQueueProvider } from './invoices/InvoiceUploadQueueContext';
import AppLayout from './components/Layout/AppLayout';
import { canUseHome } from './components/Layout/navTabs';
import ImageLibraryPage from './library/ImageLibraryPage';
import InvoicesPage from './pages/InvoicesPage';
import InvoiceDetails from './components/Invoices/InvoiceDetails';
import InvoiceOcrReviewPage from './invoices/InvoiceOcrReviewPage';
import InvoiceBulkReviewPage from './invoices/InvoiceBulkReviewPage';
import CustomersPage from './customers/CustomersPage';
import CustomerDetailsPage from './customers/CustomerDetailsPage';
import AddCustomerPage from './customers/AddCustomerPage';
import MasterPage from './masters/MasterPage';
import MasterBuilderPage from './masters/MasterBuilderPage';
import MasterRecordDetailPage from './masters/MasterRecordDetailPage';
import MasterRecordEditPage from './masters/MasterRecordEditPage';
import MasterRecordCreatePage from './masters/MasterRecordCreatePage';
import RawMaterialRateTrackingPage from './masters/RawMaterialRateTrackingPage';
import GIRNListPage from './girn/GIRNListPage';
import CreateGIRNPage from './girn/CreateGIRNPage';
import GIRNDetailPage from './girn/GIRNDetailPage';
import StockListPage from './inventory/StockListPage';
import StockDetailPage from './inventory/StockDetailPage';
import WorkCentersPage from './workCenters/WorkCentersPage';
import AddWorkCenterPage from './workCenters/AddWorkCenterPage';
import WorkCenterDetailsPage from './workCenters/WorkCenterDetailsPage';
import BlanketPosPage from './blanketPos/BlanketPosPage';
import AddBlanketPoPage from './blanketPos/AddBlanketPoPage';
import BlanketPoDetailsPage from './blanketPos/BlanketPoDetailsPage';
import DeliverySchedulesPage from './blanketPos/DeliverySchedulesPage';
import HorizonPlannerPage from './production/HorizonPlannerPage';
import MyTodayPage from './production/MyTodayPage';
import LotCardKioskPage from './production/LotCardKioskPage';
import LotCardKioskLauncherPage from './production/LotCardKioskLauncherPage';
import CampaignReviewPage from './production/CampaignReviewPage';
import NotificationsPage from './notifications/NotificationsPage';
import ProductionBoardPage from './production/ProductionBoardPage';
import ShopFloorPage from './production/ShopFloorPage';
import WorkCenterBoardPage from './production/WorkCenterBoardPage';
import ProductionCardTrackingPage from './production/ProductionCardTrackingPage';
import ReadyForDispatchPage from './production/ReadyForDispatchPage';
import OutsourcingPage from './production/OutsourcingPage';
import LeaveRequestPage from './leaveRequests/LeaveRequestPage';
import PayrollPage from './payroll/PayrollPage';
import NightShiftPage from './nightShift/NightShiftPage';
import ApprovalsPage, { DispatchApprovalsRedirect } from './approvals/ApprovalsPage';
import SalesInvoicesPage from './salesInvoices/SalesInvoicesPage';
import SalesInvoiceDetailsPage from './salesInvoices/SalesInvoiceDetailsPage';
import AddSalesInvoiceWizard from './salesInvoices/AddSalesInvoiceWizard';
import SalesPaymentsPage from './salesInvoices/SalesPaymentsPage';
import PurchasePaymentsPage from './invoices/PurchasePaymentsPage';
import CompanySettingsPage from './salesInvoices/CompanySettingsPage';
import AccountSettingsPage from './auth/AccountSettingsPage';
import NotFoundPage from './pages/NotFoundPage';
import PurchaseOrderDetailPage from './procurement/PurchaseOrderDetailPage';
import CreatePurchaseOrderWizard from './procurement/CreatePurchaseOrderWizard';
import PurchaseOrdersTab from './procurement/PurchaseOrdersTab';
import { SkeletonAuth } from './components/mes';

function PurchaseOrdersListPage() {
  return (
    <main className="mes-shell">
      <PurchaseOrdersTab />
    </main>
  );
}

function MesLoading() {
  return <SkeletonAuth />;
}

function RequireAuth() {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return <MesLoading />;
  }

  if (!user) {
    return <Navigate to="/auth/login" replace />;
  }

  // Default welcome password still in use → Account Settings (change password).
  if (
    user.must_change_password &&
    !location.pathname.startsWith('/account/settings')
  ) {
    return <Navigate to="/account/settings" replace />;
  }

  return <Outlet />;
}

function RequireAdmin() {
  const { loading, hasAccess, defaultHomePath } = useAuth();

  if (loading) {
    return <MesLoading />;
  }

  if (!hasAccess('ADMIN')) {
    return <Navigate to={defaultHomePath()} replace />;
  }

  return <Outlet />;
}

/** Full ERP shell — ADMIN, SUPERVISOR, ACCOUNTING, QC. MANAGER/OPERATOR → My Today only. */
function RequireFullApp() {
  const { loading, isFloorOnly } = useAuth();

  if (loading) {
    return <MesLoading />;
  }

  if (isFloorOnly()) {
    return <Navigate to="/production/today" replace />;
  }

  return <Outlet />;
}

/** Accounting / QC may only open their allowlisted pages. */
function RequireRestrictedPages() {
  const { loading, user, canAccessPath, defaultHomePath } = useAuth();
  const location = useLocation();

  if (loading) {
    return <MesLoading />;
  }

  if (user && !canAccessPath(location.pathname)) {
    return <Navigate to={defaultHomePath()} replace />;
  }

  return <Outlet />;
}

/** Home dashboard — everyone except work center managers (MANAGER). */
function RequireHome() {
  const { loading, user, defaultHomePath } = useAuth();

  if (loading) {
    return <MesLoading />;
  }

  if (!canUseHome(user?.accessLevel)) {
    return <Navigate to={defaultHomePath()} replace />;
  }

  return <Outlet />;
}

function PublicOnly() {
  const { user, loading, defaultHomePath } = useAuth();

  if (loading) {
    return <MesLoading />;
  }

  if (user) {
    if (user.must_change_password) {
      return <Navigate to="/account/settings" replace />;
    }
    return <Navigate to={defaultHomePath()} replace />;
  }

  return <Outlet />;
}

function HomeRedirect() {
  const { defaultHomePath } = useAuth();
  return <Navigate to={defaultHomePath()} replace />;
}

function WCCommandRedirect() {
  const { id } = useParams();
  return <Navigate to={`/production/today?wc=${id}`} replace />;
}

function CommitmentToCardRedirect() {
  const { id } = useParams();
  return <Navigate to={`/production/cards/${id}`} replace />;
}

function ComponentRedirect() {
  return <Navigate to="/masters/component" replace />;
}

function ComponentDetailRedirect() {
  const { id } = useParams();
  return <Navigate to={`/masters/component/records/${id}`} replace />;
}

export default function App() {
  return (
    <DialogProvider>
    <AuthProvider>
      <SocketProvider>
      <Routes>
        <Route element={<PublicOnly />}>
          <Route path="/auth/login" element={<LoginPage />} />
        </Route>

        <Route element={<RequireAuth />}>
          {/* Bare full-screen kiosk (no app menu); access is checked per work center by the API. */}
          <Route path="/production/kiosk/:wcId" element={<LotCardKioskPage />} />
          <Route
            element={
              <MastersNavProvider>
                <InvoiceUploadQueueProvider>
                  <AppLayout />
                </InvoiceUploadQueueProvider>
              </MastersNavProvider>
            }
          >
            <Route element={<RequireHome />}>
              <Route path="/home" element={<HomePage />} />
            </Route>

            <Route element={<RequireFullApp />}>
              <Route element={<RequireRestrictedPages />}>
              <Route element={<RequireAdmin />}>
                <Route path="/home/sample-cards" element={<SampleShopCardsPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/purchase-orders" element={<PurchaseOrdersListPage />} />
                <Route path="/purchase-orders/create" element={<CreatePurchaseOrderWizard />} />
                <Route path="/purchase-orders/:id" element={<PurchaseOrderDetailPage />} />
              </Route>
              <Route path="/attendance" element={<AttendancePage />} />
              <Route path="/payroll" element={<PayrollPage />} />
              <Route path="/night-shift" element={<NightShiftPage />} />
              <Route path="/employees" element={<EmployeesPage />} />
              <Route path="/employees/add" element={<AddEmployeePage />} />
              <Route path="/employees/:id" element={<EmployeeDetailsPage />} />
              <Route path="/employees/:id/edit" element={<EmployeeDetailsPage />} />
              <Route path="/suppliers" element={<SuppliersPage />} />
              <Route path="/suppliers/add" element={<AddSupplierPage />} />
              <Route path="/suppliers/:id" element={<SupplierDetailsPage />} />
              <Route path="/suppliers/:id/invoices" element={<SupplierDetailsPage />} />
              <Route path="/suppliers/:id/edit" element={<SupplierDetailsPage />} />
              <Route path="/components" element={<ComponentRedirect />} />
              <Route path="/components/:id" element={<ComponentDetailRedirect />} />
              <Route path="/images" element={<ImageLibraryPage />} />
              <Route path="/invoices" element={<InvoicesPage />} />
              <Route path="/raw-material-rates" element={<RawMaterialRateTrackingPage />} />
              <Route path="/purchase-payments" element={<PurchasePaymentsPage />} />
              <Route path="/invoices/bulk-review" element={<InvoiceBulkReviewPage />} />
              <Route path="/invoices/:id/review" element={<InvoiceOcrReviewPage />} />
              <Route path="/invoices/:id" element={<InvoiceDetails />} />
              <Route path="/sales-invoices" element={<SalesInvoicesPage />} />
              <Route path="/sales-invoices/new" element={<AddSalesInvoiceWizard />} />
              <Route path="/sales-invoices/settings" element={<CompanySettingsPage />} />
              <Route path="/sales-invoices/:id" element={<SalesInvoiceDetailsPage />} />
              <Route path="/sales-payments" element={<SalesPaymentsPage />} />
              <Route path="/customers" element={<CustomersPage />} />
              <Route path="/customers/:id" element={<CustomerDetailsPage />} />
              <Route path="/customers/add" element={<AddCustomerPage />} />
              <Route path="/customers/:id/edit" element={<CustomerDetailsPage />} />
              <Route path="/masters/:slug/records/new" element={<MasterRecordCreatePage />} />
              <Route path="/masters/:slug/records/:id/edit" element={<MasterRecordEditPage />} />
              <Route path="/masters/:slug/records/:id" element={<MasterRecordDetailPage />} />
              <Route path="/masters/:slug" element={<MasterPage />} />
              <Route path="/masters/config/new" element={<MasterBuilderPage />} />
              <Route path="/masters/config/:id" element={<MasterBuilderPage />} />
              <Route path="/girn" element={<GIRNListPage />} />
              <Route path="/girn/create" element={<CreateGIRNPage />} />
              <Route path="/girn/:id" element={<GIRNDetailPage />} />
              <Route path="/stock" element={<StockListPage />} />
              <Route path="/stock/:id" element={<StockDetailPage />} />
              <Route path="/work-centers" element={<WorkCentersPage />} />
              <Route path="/work-centers/add" element={<AddWorkCenterPage />} />
              <Route path="/work-centers/:id" element={<WorkCenterDetailsPage />} />
              <Route path="/work-centers/:id/edit" element={<WorkCenterDetailsPage />} />
              <Route path="/blanket-pos" element={<BlanketPosPage />} />
              <Route path="/blanket-pos/add" element={<AddBlanketPoPage />} />
              <Route path="/blanket-pos/:id" element={<BlanketPoDetailsPage />} />
              <Route path="/delivery-schedules" element={<DeliverySchedulesPage />} />
              <Route path="/production/horizon-planner" element={<HorizonPlannerPage />} />
              <Route path="/production/campaigns" element={<CampaignReviewPage />} />
              <Route path="/production/shop-floor" element={<ShopFloorPage />} />
              <Route path="/production/work-centers" element={<WorkCenterBoardPage />} />
              <Route path="/production/dispatch" element={<ReadyForDispatchPage />} />
              <Route path="/approvals" element={<ApprovalsPage />} />
              <Route path="/dispatch-approvals" element={<DispatchApprovalsRedirect />} />
              <Route path="/production/outsource" element={<OutsourcingPage />} />
              <Route path="/production" element={<ProductionBoardPage />} />
              <Route path="/production/cards/:id" element={<ProductionCardTrackingPage />} />
              <Route path="/production/commitments/:id" element={<CommitmentToCardRedirect />} />
              </Route>
            </Route>

            {/* Shop-floor only: My Today + Leave (MANAGER / OPERATOR). */}
            <Route path="/production/today" element={<MyTodayPage />} />
            <Route path="/production/kiosk" element={<LotCardKioskLauncherPage />} />
            <Route path="/leave-requests" element={<LeaveRequestPage />} />
            <Route path="/account/settings" element={<AccountSettingsPage />} />
            <Route path="/production/wc-command/:id" element={<WCCommandRedirect />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>

        <Route path="/" element={<HomeRedirect />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
      </SocketProvider>
    </AuthProvider>
    </DialogProvider>
  );
}
