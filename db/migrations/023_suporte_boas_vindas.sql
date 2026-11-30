-- Suporte AgarraMais: cumprimento + boas-vindas da equipe (texto fixo usado 58 vezes) como resposta pronta
INSERT INTO app.quick_replies (instance, intent, periodo, perfil, text, source, vezes_equipe) VALUES
  ('suporte', 'saudacao_simples', 'manha', 'todos', $q$Olá Cliente Agarra Mais, bom dia! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58),
  ('suporte', 'saudacao_pergunta', 'manha', 'todos', $q$Olá Cliente Agarra Mais, bom dia! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58),
  ('suporte', 'saudacao_simples', 'tarde', 'todos', $q$Olá Cliente Agarra Mais, boa tarde! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58),
  ('suporte', 'saudacao_pergunta', 'tarde', 'todos', $q$Olá Cliente Agarra Mais, boa tarde! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58),
  ('suporte', 'saudacao_simples', 'noite', 'todos', $q$Olá Cliente Agarra Mais, boa noite! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58),
  ('suporte', 'saudacao_pergunta', 'noite', 'todos', $q$Olá Cliente Agarra Mais, boa noite! Tudo bem?😃

Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe: 

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*$q$, 'manual', 58)
ON CONFLICT (instance, intent, periodo, perfil, text) DO UPDATE SET source = 'manual', active = true;
