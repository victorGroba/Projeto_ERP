import axios from 'axios';

/**
 * Cliente HTTP para chamadas à API v2 da Conta Azul.
 * Base URL: https://api-v2.contaazul.com
 * Suporta auto-refresh de tokens via OAuth2 Cognito.
 */
export class ContaAzulAPI {
    private baseURL = 'https://api-v2.contaazul.com/v1';
    private authURL = 'https://auth.contaazul.com';
    private accessToken: string;
    private refreshToken: string;
    private clientId: string;
    private clientSecret: string;
    // Chamado logo após cada renovação bem-sucedida. O refresh token GIRA a cada
    // renovação (o anterior deixa de valer na hora), então quem cria o cliente
    // precisa gravar o par novo imediatamente — se gravar só no fim do trabalho e
    // o trabalho falhar no meio, o banco fica com um refresh token já invalidado
    // e toda chamada seguinte volta 'invalid_grant' até reconectar o Conta Azul.
    private onTokensRenovados?: (accessToken: string, refreshToken: string) => Promise<void>;
    // Renovação em andamento, compartilhada: chamadas paralelas que tomam 401 ao
    // mesmo tempo esperam a mesma renovação em vez de cada uma girar o token
    // (a segunda usaria o refresh token que a primeira acabou de invalidar).
    private renovacaoEmAndamento: Promise<boolean> | null = null;

    constructor(
        accessToken: string,
        refreshToken: string = '',
        clientId: string = '',
        clientSecret: string = '',
        onTokensRenovados?: (accessToken: string, refreshToken: string) => Promise<void>,
    ) {
        this.accessToken = accessToken;
        this.refreshToken = refreshToken;
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.onTokensRenovados = onTokensRenovados;
    }

    private getHeaders() {
        return {
            'Authorization': `Bearer ${this.accessToken}`,
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        };
    }

    /**
     * Tenta renovar o Access Token usando o Refresh Token
     */
    async tryRefreshToken(): Promise<boolean> {
        if (!this.renovacaoEmAndamento) {
            this.renovacaoEmAndamento = this.renovarToken().finally(() => { this.renovacaoEmAndamento = null; });
        }
        return this.renovacaoEmAndamento;
    }

    private async renovarToken(): Promise<boolean> {
        if (!this.refreshToken || !this.clientId || !this.clientSecret) {
            console.warn('[ContaAzulAPI] Sem credenciais completas para refresh.');
            return false;
        }
        try {
            const basicAuth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
            const params = new URLSearchParams();
            params.append('grant_type', 'refresh_token');
            params.append('refresh_token', this.refreshToken);

            const response = await postTokenComFallback(params, basicAuth);

            if (response.data.access_token) {
                this.accessToken = response.data.access_token;
                if (response.data.refresh_token) {
                    this.refreshToken = response.data.refresh_token;
                }
                console.log('[ContaAzulAPI] ✅ Token renovado com sucesso!');
                if (this.onTokensRenovados) {
                    try {
                        await this.onTokensRenovados(this.accessToken, this.refreshToken);
                    } catch (e: any) {
                        console.error('[ContaAzulAPI] ❌ Token renovado mas NÃO gravado:', e.message);
                    }
                }
                return true;
            }
            return false;
        } catch (error: any) {
            console.error('[ContaAzulAPI] ❌ Falha ao renovar token:', error.response?.data || error.message);
            return false;
        }
    }

    getAccessToken() { return this.accessToken; }
    getRefreshTokenValue() { return this.refreshToken; }

    /**
     * GET com retry automático (refresh se 401; backoff se erro transitório).
     * Importante: em erro transitório esgotado, LANÇA em vez de devolver null —
     * um retorno null era tratado por paginateAll() como "acabaram as páginas",
     * truncando a sincronização silenciosamente (e sub-contando despesas/receitas
     * sem avisar ninguém) quando na verdade era só uma falha de rede/503 pontual.
     */
    private async getWithRetry(url: string, tentativa: number = 1): Promise<any> {
        const MAX_TENTATIVAS = 4;
        try {
            const response = await axios.get(url, { headers: this.getHeaders() });
            return response.data;
        } catch (error: any) {
            if (error.response?.status === 401) {
                console.log('[ContaAzulAPI] Token expirado, tentando refresh...');
                const refreshed = await this.tryRefreshToken();
                if (refreshed) {
                    const retryResponse = await axios.get(url, { headers: this.getHeaders() });
                    return retryResponse.data;
                }
            }

            const status = error.response?.status;
            const transitorio = !status || status === 429 || status >= 500; // sem resposta = erro de rede
            if (transitorio && tentativa < MAX_TENTATIVAS) {
                const esperaMs = 1000 * 2 ** (tentativa - 1); // 1s, 2s, 4s
                console.warn(`[ContaAzulAPI] Erro transitório (tentativa ${tentativa}/${MAX_TENTATIVAS}), retentando em ${esperaMs}ms:`, url, status || error.message);
                await new Promise(r => setTimeout(r, esperaMs));
                return this.getWithRetry(url, tentativa + 1);
            }

            console.error('[ContaAzulAPI] ❌ Erro definitivo (sem mais retries):', url, status, error.message);
            if (error.response?.data) console.error('[ContaAzulAPI] Corpo da resposta de erro:', JSON.stringify(error.response.data));
            throw error;
        }
    }

    // ============================================
    // FINANCEIRO
    // ============================================

    /** Categorias financeiras (Receita/Despesa) */
    async getCategorias(page: number = 1, size: number = 200): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/categorias?pagina=${page}&tamanhoPagina=${size}`);
    }

    /** Categorias DRE */
    async getCategoriasDRE(): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/financeiro/categorias-dre`);
    }

    /** Centros de custo */
    async getCentrosDeCusto(page: number = 1, size: number = 200): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/centro-de-custo?pagina=${page}&tamanhoPagina=${size}`);
    }

    /** Contas financeiras (bancárias) */
    async getContasFinanceiras(): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/conta-financeira`);
    }

    /** Contas a RECEBER (receitas) - com filtros */
    async getContasAReceber(params: {
        dataVencimentoInicio?: string;
        dataVencimentoFim?: string;
        dataCompetenciaInicio?: string;
        dataCompetenciaFim?: string;
        pagina?: number;
        tamanhoPagina?: number;
    } = {}): Promise<any> {
        const queryParams = new URLSearchParams();
        if (params.dataVencimentoInicio) queryParams.append('data_vencimento_de', params.dataVencimentoInicio);
        if (params.dataVencimentoFim) queryParams.append('data_vencimento_ate', params.dataVencimentoFim);
        if (params.dataCompetenciaInicio) queryParams.append('data_competencia_de', params.dataCompetenciaInicio);
        if (params.dataCompetenciaFim) queryParams.append('data_competencia_ate', params.dataCompetenciaFim);
        queryParams.append('pagina', String(params.pagina || 1));
        queryParams.append('tamanhoPagina', String(params.tamanhoPagina || 200));

        return this.getWithRetry(
            `${this.baseURL}/financeiro/eventos-financeiros/contas-a-receber/buscar?${queryParams.toString()}`
        );
    }

    /** Contas a PAGAR (despesas) - com filtros */
    async getContasAPagar(params: {
        dataVencimentoInicio?: string;
        dataVencimentoFim?: string;
        dataCompetenciaInicio?: string;
        dataCompetenciaFim?: string;
        dataPagamentoInicio?: string;
        dataPagamentoFim?: string;
        pagina?: number;
        tamanhoPagina?: number;
    } = {}): Promise<any> {
        const queryParams = new URLSearchParams();
        if (params.dataVencimentoInicio) queryParams.append('data_vencimento_de', params.dataVencimentoInicio);
        if (params.dataVencimentoFim) queryParams.append('data_vencimento_ate', params.dataVencimentoFim);
        if (params.dataCompetenciaInicio) queryParams.append('data_competencia_de', params.dataCompetenciaInicio);
        if (params.dataCompetenciaFim) queryParams.append('data_competencia_ate', params.dataCompetenciaFim);
        if (params.dataPagamentoInicio) queryParams.append('data_pagamento_de', params.dataPagamentoInicio);
        if (params.dataPagamentoFim) queryParams.append('data_pagamento_ate', params.dataPagamentoFim);
        queryParams.append('pagina', String(params.pagina || 1));
        queryParams.append('tamanhoPagina', String(params.tamanhoPagina || 200));

        return this.getWithRetry(
            `${this.baseURL}/financeiro/eventos-financeiros/contas-a-pagar/buscar?${queryParams.toString()}`
        );
    }

    /**
     * Detalhe de uma parcela (id do item de contas-a-pagar/receber/buscar).
     * Traz `evento.rateio` com o vínculo categoria × centro de custo e valores
     * do evento inteiro — a lista só traz categorias e CCs soltos.
     */
    async getParcela(id: string): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/financeiro/eventos-financeiros/parcelas/${encodeURIComponent(id)}`);
    }

    // ============================================
    // VENDAS
    // ============================================

    /** Buscar vendas com filtros */
    async getVendas(params: {
        dataInicio?: string;
        dataFim?: string;
        pagina?: number;
        tamanhoPagina?: number;
    } = {}): Promise<any> {
        const queryParams = new URLSearchParams();
        if (params.dataInicio) queryParams.append('emissao_de', params.dataInicio);
        if (params.dataFim) queryParams.append('emissao_ate', params.dataFim);
        queryParams.append('pagina', String(params.pagina || 1));
        queryParams.append('tamanhoPagina', String(params.tamanhoPagina || 200));

        return this.getWithRetry(`${this.baseURL}/venda/busca?${queryParams.toString()}`);
    }

    /** Detalhes de uma venda por ID */
    async getVendaById(id: string): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/venda/${id}`);
    }

    /** Itens de uma venda ({ nome, descricao, tipo, quantidade, valor }) */
    async getItensVenda(id: string): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/venda/${encodeURIComponent(id)}/itens`);
    }

    /** Vendedores */
    async getVendedores(): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/venda/vendedores`);
    }

    // ============================================
    // PESSOAS (Clientes/Fornecedores)
    // ============================================

    /** Buscar pessoas com filtros */
    async getPessoas(params: {
        pagina?: number;
        tamanhoPagina?: number;
        busca?: string;
        tipoPerfil?: 'Cliente' | 'Fornecedor' | 'Transportadora';
        comEndereco?: boolean;
    } = {}): Promise<any> {
        const queryParams = new URLSearchParams();
        queryParams.append('pagina', String(params.pagina || 1));
        queryParams.append('tamanho_pagina', String(params.tamanhoPagina || 200));
        if (params.busca) queryParams.append('busca', params.busca);
        queryParams.append('tipo_perfil', params.tipoPerfil || 'Cliente');
        queryParams.append('com_endereco', String(params.comEndereco ?? true));

        return this.getWithRetry(`${this.baseURL}/pessoas?${queryParams.toString()}`);
    }

    /** Cadastro completo de uma pessoa pelo UUID */
    async getPessoaById(id: string): Promise<any> {
        return this.getWithRetry(`${this.baseURL}/pessoas/${encodeURIComponent(id)}`);
    }

    // ============================================
    // NOTAS FISCAIS
    // ============================================

    /** Buscar notas fiscais */
    async getNotasFiscais(params: {
        tipo?: string;
        pagina?: number;
        tamanhoPagina?: number;
    } = {}): Promise<any> {
        const queryParams = new URLSearchParams();
        if (params.tipo) queryParams.append('tipo', params.tipo);
        queryParams.append('pagina', String(params.pagina || 1));
        queryParams.append('tamanhoPagina', String(params.tamanhoPagina || 200));

        return this.getWithRetry(`${this.baseURL}/notas-fiscais?${queryParams.toString()}`);
    }

    /**
     * NFS-e emitidas, por data de competencia (janela maxima de 15 dias, ate
     * 100 por pagina). Traz todos os status, inclusive CANCELADA. O valor
     * (`valor_total_nfse`) e o liquido das retencoes federais.
     */
    async getNotasFiscaisServico(params: { de: string; ate: string; pagina?: number }): Promise<any> {
        const queryParams = new URLSearchParams({
            data_competencia_de: params.de,
            data_competencia_ate: params.ate,
            pagina: String(params.pagina || 1),
            tamanho_pagina: '100',
        });
        return this.getWithRetry(`${this.baseURL}/notas-fiscais-servico?${queryParams.toString()}`);
    }
}


// Endpoints de token do Conta Azul. O antigo (auth.contaazul.com/oauth2/token)
// renova os tokens emitidos antes da troca da tela de login (01/10/2026); a
// documentação nova manda trocar o código e renovar em api-v2.contaazul.com/oauth/token.
// Uma recusa (4xx) não consome o código nem gira o refresh token, então tentar
// o outro endpoint em seguida é seguro.
export const TOKEN_URL_NOVO = 'https://api-v2.contaazul.com/oauth/token';
export const TOKEN_URL_ANTIGO = 'https://auth.contaazul.com/oauth2/token';

export async function postTokenComFallback(
    params: URLSearchParams,
    basicAuth: string,
    ordem: string[] = [TOKEN_URL_ANTIGO, TOKEN_URL_NOVO],
) {
    const headers = { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/x-www-form-urlencoded' };
    let ultimoErro: any;
    for (const url of ordem) {
        try {
            return await axios.post(url, params.toString(), { headers });
        } catch (error: any) {
            ultimoErro = error;
            const status = error.response?.status;
            if (!status || status >= 500) throw error; // rede/servidor: não insiste noutro endpoint
            console.warn(`[ContaAzulAPI] ${url} recusou (${status} ${JSON.stringify(error.response?.data)}); tentando o próximo endpoint.`);
        }
    }
    throw ultimoErro;
}
