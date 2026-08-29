require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  EmbedBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const config = require('./config.json');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // нужен, чтобы видеть вложения в сообщениях пользователей
  ],
});

// Временное хранилище: пока пользователь заполняет форму, храним его выбор роли/подразделения тут
// userId -> { roleId, label, value }
const pendingSelection = new Map();

client.once(Events.ClientReady, (c) => {
  console.log(`Бот запущен как ${c.user.tag}`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    // 1) Команда /request — показываем select menu с подразделениями
    if (interaction.isChatInputCommand() && interaction.commandName === 'request') {
      const select = new StringSelectMenuBuilder()
        .setCustomId('request_department_select')
        .setPlaceholder('Выберите подразделение, которое нужно запросить')
        .addOptions(
          config.departments.map((d) => ({
            label: d.label,
            value: d.value,
          }))
        );

      const row = new ActionRowBuilder().addComponents(select);

      await interaction.reply({
        content: 'Выберите подразделение, которое нужно запросить:',
        components: [row],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // 2) Пользователь выбрал подразделение в списке — открываем модалку с полями
    if (interaction.isStringSelectMenu() && interaction.customId === 'request_department_select') {
      const chosenValue = interaction.values[0];
      const department = config.departments.find((d) => d.value === chosenValue);

      if (!department) {
        await interaction.update({
          content: 'Ошибка: подразделение не найдено в конфиге. Сообщите администратору.',
          components: [],
        });
        return;
      }

      pendingSelection.set(interaction.user.id, {
        roleId: department.roleId,
        label: department.label,
        value: department.value,
      });

      const modal = new ModalBuilder()
        .setCustomId('request_modal')
        .setTitle('Заявка на подразделение');

      const nicknameInput = new TextInputBuilder()
        .setCustomId('nickname')
        .setLabel('Ваш никнейм')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100);

      const markingInput = new TextInputBuilder()
        .setCustomId('marking')
        .setLabel('Маркировка')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100);

      const subdivisionInput = new TextInputBuilder()
        .setCustomId('subdivision')
        .setLabel('Ваше подразделение')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100);

      const situationInput = new TextInputBuilder()
        .setCustomId('situation')
        .setLabel('Ситуация')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(1000);

      const locationInput = new TextInputBuilder()
        .setCustomId('location')
        .setLabel('Локация')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(200);

      modal.addComponents(
        new ActionRowBuilder().addComponents(nicknameInput),
        new ActionRowBuilder().addComponents(markingInput),
        new ActionRowBuilder().addComponents(subdivisionInput),
        new ActionRowBuilder().addComponents(situationInput),
        new ActionRowBuilder().addComponents(locationInput)
      );

      await interaction.showModal(modal);
      return;
    }

    // 3) Пользователь отправил модалку — просим прислать скриншот локации отдельным сообщением
    if (interaction.isModalSubmit() && interaction.customId === 'request_modal') {
      const selection = pendingSelection.get(interaction.user.id);

      if (!selection) {
        await interaction.reply({
          content: 'Сессия истекла, начните заново через /request.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const data = {
        nickname: interaction.fields.getTextInputValue('nickname'),
        marking: interaction.fields.getTextInputValue('marking'),
        subdivision: interaction.fields.getTextInputValue('subdivision'),
        situation: interaction.fields.getTextInputValue('situation'),
        location: interaction.fields.getTextInputValue('location'),
      };

      const waitSeconds = config.imageWaitSeconds || 120;

      await interaction.reply({
        content: `Форма принята. Теперь пришлите **скриншот своей внутриигровой локации** одним сообщением в этот канал (в течение ${waitSeconds} сек). Если не пришлёте вовремя, заявка будет отправлена без изображения.`,
        flags: MessageFlags.Ephemeral,
      });

      const channel = interaction.channel;
      const filter = (m) => m.author.id === interaction.user.id && m.attachments.size > 0;

      const collector = channel.createMessageCollector({
        filter,
        max: 1,
        time: waitSeconds * 1000,
      });

      collector.on('collect', async (message) => {
        const attachment = message.attachments.find(
          (a) =>
            a.contentType?.startsWith('image/') ||
            /\.(png|jpe?g|gif|webp)$/i.test(a.name || '')
        );

        await postRequestEmbed(interaction, selection, data, attachment || null);

        // Подчищаем служебное сообщение со скриншотом, если у бота есть права.
        // Картинка к этому моменту уже скачана и перезалита к финальному Embed,
        // поэтому удаление исходного сообщения на неё больше не влияет.
        message.delete().catch(() => {});

        pendingSelection.delete(interaction.user.id);
      });

      collector.on('end', async (collected) => {
        if (collected.size === 0) {
          await postRequestEmbed(interaction, selection, data, null);
          pendingSelection.delete(interaction.user.id);
        }
      });

      return;
    }

    // 4) Нажатие кнопки "Отреагировать" — добавляем никнейм нажавшего в поле "Отреагировали"
    if (interaction.isButton() && interaction.customId === 'react_request') {
      const oldEmbed = interaction.message.embeds[0];
      const updatedEmbed = EmbedBuilder.from(oldEmbed);

      const fields = updatedEmbed.data.fields || [];
      const reactIndex = fields.findIndex((f) => f.name === 'Отреагировали');
      const mention = `<@${interaction.user.id}>`;

      const currentValue = reactIndex !== -1 ? fields[reactIndex].value : '—';
      const currentList = currentValue === '—' ? [] : currentValue.split('\n');

      if (currentList.includes(mention)) {
        await interaction.reply({
          content: 'Вы уже отмечены как отреагировавший на этот запрос.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      currentList.push(mention);
      const newValue = currentList.join('\n');

      if (reactIndex !== -1) {
        fields[reactIndex] = { ...fields[reactIndex], value: newValue };
      } else {
        // На случай если заявка была создана до появления этой функции
        fields.push({ name: 'Отреагировали', value: newValue, inline: false });
      }
      updatedEmbed.setFields(fields);

      await interaction.update({
        embeds: [updatedEmbed],
        components: interaction.message.components, // сохраняем кнопки как были
      });
      return;
    }

    // 5) Нажатие кнопки "Закрыть запрос" под уже опубликованной заявкой
    if (interaction.isButton() && interaction.customId.startsWith('close_request_')) {
      const creatorId = interaction.customId.replace('close_request_', '');

      if (interaction.user.id !== creatorId) {
        await interaction.reply({
          content: 'Закрыть эту заявку может только её автор.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const oldEmbed = interaction.message.embeds[0];
      const updatedEmbed = EmbedBuilder.from(oldEmbed).setColor(0x718096).setImage(null);

      const fields = (updatedEmbed.data.fields || []).map((f) =>
        f.name === 'Статус' ? { ...f, value: '🔴 Закрыто' } : f
      );
      updatedEmbed.setFields(fields);

      await interaction.update({
        embeds: [updatedEmbed],
        components: [], // кнопка полностью убирается после закрытия запроса
        attachments: [], // убирает вложение (картинку) из сообщения и из хранилища Discord
      });

      return;
    }
  } catch (err) {
    console.error('Ошибка обработки взаимодействия:', err);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction
        .reply({ content: 'Произошла ошибка. Попробуйте ещё раз.', flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  }
});

async function postRequestEmbed(interaction, selection, data, sourceAttachment) {
  const targetChannel = await client.channels.fetch(config.targetChannelId).catch(() => null);

  if (!targetChannel) {
    console.error('Не найден целевой канал targetChannelId из config.json');
    return;
  }

  const embed = new EmbedBuilder()
    .setTitle('📋 ЗАПРОС ПОДДЕРЖКИ')
    .setColor(0x2b6cb0)
    .addFields(
      { name: 'Статус', value: '🟢 Актуально', inline: false },
      { name: 'Ваш никнейм', value: data.nickname, inline: true },
      { name: 'Маркировка', value: data.marking, inline: true },
      { name: '\u200b', value: '\u200b', inline: true },
      { name: 'Подразделение', value: data.subdivision, inline: true },
      { name: 'Запрашиваемое подразделение', value: selection.label, inline: true },
      { name: '\u200b', value: '\u200b', inline: true },
      { name: 'Ситуация', value: data.situation, inline: false },
      { name: 'Локация', value: data.location, inline: false },
      { name: 'Отреагировали', value: '—', inline: false }
    )
    .setFooter({
      text: `Заявитель: ${interaction.user.tag}`,
      iconURL: interaction.user.displayAvatarURL(),
    })
    .setTimestamp();

  // Кнопку "Закрыть запрос" может нажать только автор заявки — его ID зашит в customId
  const closeButton = new ButtonBuilder()
    .setCustomId(`close_request_${interaction.user.id}`)
    .setLabel('Закрыть запрос')
    .setStyle(ButtonStyle.Danger);

  // Кнопку "Отреагировать" может нажать любой пользователь
  const reactButton = new ButtonBuilder()
    .setCustomId('react_request')
    .setLabel('Отреагировать')
    .setStyle(ButtonStyle.Success)
    .setEmoji('🙋');

  const buttonRow = new ActionRowBuilder().addComponents(reactButton, closeButton);

  const sendPayload = {
    content: `<@&${selection.roleId}>`,
    embeds: [embed],
    components: [buttonRow],
    allowedMentions: { roles: [selection.roleId] },
  };

  // Скачиваем картинку и перезаливаем её как собственное вложение к этому сообщению.
  // Так изображение не зависит от исходного (временного) сообщения пользователя,
  // которое бот удаляет сразу после отправки заявки.
  if (sourceAttachment) {
    try {
      const response = await fetch(sourceAttachment.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());

      const extMatch = /\.[a-zA-Z0-9]+$/.exec(sourceAttachment.name || '');
      const fileName = 'location' + (extMatch ? extMatch[0] : '.png');

      const file = new AttachmentBuilder(buffer, { name: fileName });
      embed.setImage(`attachment://${fileName}`);

      sendPayload.files = [file];
    } catch (err) {
      console.error('Не удалось скачать/перезалить изображение:', err);
      // Отправляем заявку без картинки, но не теряем её из-за ошибки загрузки
    }
  }

  await targetChannel.send(sendPayload);
}

client.login(process.env.DISCORD_TOKEN);
