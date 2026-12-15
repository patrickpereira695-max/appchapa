import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let displayMessage = error.message || 'Erro inesperado na aplicação.';
    try {
      const parsed = JSON.parse(displayMessage) as { error?: string };
      if (parsed && typeof parsed.error === 'string') {
        displayMessage = parsed.error;
      }
    } catch {
      // plain string message
    }
    return { hasError: true, message: displayMessage };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('ErrorBoundary caught error:', error, info);
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#f4f6f9] flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white border border-red-200 rounded-lg p-6 shadow-sm space-y-3">
            <h2 className="text-base font-bold text-[#0B1F3A]">
              Ocorreu um erro ao carregar o sistema
            </h2>
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-3 break-words">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full h-9 px-4 text-xs font-semibold text-white bg-[#1D63DC] hover:bg-[#1752ba] rounded-md transition-colors"
            >
              Recarregar Página
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
